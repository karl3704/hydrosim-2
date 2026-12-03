import { type SimStateArena } from '../state/arena';
import { SOIL_MATERIALS } from '../state/soilProfiles';
import { VEGETATION_SPECS } from '../state/vegetationSpecs';
import {
  computeDryCrustFactor,
  computeGreenAmptCapacity,
  DEFAULT_INFILTRATION_PARAMS,
} from '../subsurface/infiltration';
import { desingularizeVelocity } from '../swe/hllFlux';
import {
  NO_DEPTH_SENTINEL,
  type ColumnLayerSummary,
  type ColumnProfileScratch,
  type ColumnProfileSnapshot,
  type ColumnRect,
  type StatBand,
} from './columnTypes';
import {
  computeCellBedrockDepth,
  computeCellRootZoneSaturation,
  evalCellGroundwaterKernel,
  type MutableGroundwaterCell,
} from './derivedFields';

const SURFACE_WET_EPS_M = 1e-4;
const MS_TO_MM_PER_HR = 3_600_000;

interface BandAccum { sum: number; min: number; max: number; count: number; }
function makeAccum(): BandAccum { return { sum: 0, min: Number.POSITIVE_INFINITY, max: Number.NEGATIVE_INFINITY, count: 0 }; }
function pushAccum(a: BandAccum, v: number): void { a.sum += v; if (v < a.min) a.min = v; if (v > a.max) a.max = v; a.count++; }
function finishAccum(a: BandAccum): StatBand { return a.count === 0 ? { mean: 0, min: 0, max: 0 } : { mean: a.sum / a.count, min: a.min, max: a.max }; }
function finishOpt(a: BandAccum): StatBand | null { return a.count === 0 ? null : { mean: a.sum / a.count, min: a.min, max: a.max }; }

/** Allocates reusable histogram scratch buffers for zero-alloc column inspection queries. */
export function createColumnProfileScratch(): ColumnProfileScratch {
  return { matCounts: new Uint32Array(16), luCounts: new Uint32Array(16) };
}

/** Clamps and orders a ColumnRect into valid inclusive grid coordinates [0..nx-1, 0..ny-1]. */
export function normalizeColumnRect(rect: ColumnRect, nx: number, ny: number): ColumnRect {
  const maxX = Math.max(0, nx - 1);
  const maxY = Math.max(0, ny - 1);
  const ax = Math.max(0, Math.min(maxX, Math.round(rect.x0)));
  const bx = Math.max(0, Math.min(maxX, Math.round(rect.x1)));
  const ay = Math.max(0, Math.min(maxY, Math.round(rect.y0)));
  const by = Math.max(0, Math.min(maxY, Math.round(rect.y1)));
  return { x0: ax < bx ? ax : bx, y0: ay < by ? ay : by, x1: ax > bx ? ax : bx, y1: ay > by ? ay : by };
}

function computeCellInfiltrationRateMmPerHr(arena: SimStateArena, cellIdx: number): number {
  const h = arena.h[cellIdx] ?? 0;
  if (h <= SURFACE_WET_EPS_M) return 0;
  const dz0 = arena.layerDz[cellIdx] ?? 0;
  const phi0 = arena.layerPorosity[cellIdx] ?? 0;
  const ks0 = arena.layerKs[cellIdx] ?? 0;
  const theta0 = arena.layerTheta[cellIdx] ?? 0;
  if (dz0 <= 0 || phi0 <= 0 || ks0 <= 0 || theta0 >= phi0) return 0;
  const mat = SOIL_MATERIALS[arena.layerMatId[cellIdx] ?? 0];
  if (!mat) return 0;
  const p = DEFAULT_INFILTRATION_PARAMS;
  const veg = VEGETATION_SPECS[arena.vegType[cellIdx] ?? 0];
  const rootScale = veg ? veg.rootMacroporeScale : 0;
  const fRoot = 1 + rootScale * (p.maxRootFactor - 1) * (1 - Math.exp(-Math.max(0, arena.vegAge[cellIdx] ?? 0) / p.rootMaturityYears));
  const fCrust = computeDryCrustFactor(theta0, phi0, mat.residualTheta, p);
  const capMs = computeGreenAmptCapacity(ks0 * fCrust * fRoot, mat.suctionHeadM, h, phi0, theta0, arena.cumInfil[cellIdx] ?? 0, p.minCumInfilM);
  return Math.max(0, capMs * MS_TO_MM_PER_HR);
}

function argMaxUint32(counts: Uint32Array): { readonly id: number; readonly count: number } {
  let id = 0;
  let count = 0;
  for (let i = 0; i < counts.length; i++) {
    const c = counts[i]!;
    if (c > count) { count = c; id = i; }
  }
  return { id, count };
}

/**
 * Pure read-only column/area inspector aggregating surface flow (incl. wet-only stats),
 * 5..10 soil layers, root-zone saturation, groundwater/perched depth, bedrock depth & infiltration rate.
 */
export function computeColumnProfile(
  arena: SimStateArena,
  rawRect: ColumnRect,
  scratch: ColumnProfileScratch = createColumnProfileScratch(),
): ColumnProfileSnapshot {
  const { nx, ny, dx, nLayers } = arena.config;
  const rect = normalizeColumnRect(rawRect, nx, ny);
  const count = (rect.x1 - rect.x0 + 1) * (rect.y1 - rect.y0 + 1);
  const areaM2 = count * dx * dx;

  const { cellCount, z, h, qx, qy, snowSwe, landuseId, cumInfil, layerDz, layerPorosity, layerKs, layerTheta, layerMatId } = arena;
  const { matCounts, luCounts } = scratch;
  luCounts.fill(0);

  const elevAcc = makeAccum(), depthAcc = makeAccum(), speedAcc = makeAccum(), snowAcc = makeAccum();
  const wetDepthAcc = makeAccum(), wetSpeedAcc = makeAccum(), rootSatAcc = makeAccum();
  const gwAcc = makeAccum(), bedrockAcc = makeAccum(), cumInfilAcc = makeAccum(), infilRateAcc = makeAccum();
  let vxWetSum = 0, vyWetSum = 0, perchedCount = 0;
  const gwSlot: MutableGroundwaterCell = { depthM: NO_DEPTH_SENTINEL, perched: 0 };

  for (let y = rect.y0; y <= rect.y1; y++) {
    const rowOff = y * nx;
    for (let x = rect.x0; x <= rect.x1; x++) {
      const idx = rowOff + x;
      const hi = h[idx] ?? 0;
      const vx = hi > 0 ? desingularizeVelocity(hi, qx[idx] ?? 0) : 0;
      const vy = hi > 0 ? desingularizeVelocity(hi, qy[idx] ?? 0) : 0;
      const spd = Math.hypot(vx, vy);

      pushAccum(elevAcc, z[idx] ?? 0);
      pushAccum(depthAcc, hi);
      pushAccum(speedAcc, spd);
      pushAccum(snowAcc, snowSwe[idx] ?? 0);
      if (hi > SURFACE_WET_EPS_M) {
        pushAccum(wetDepthAcc, hi);
        pushAccum(wetSpeedAcc, spd);
        vxWetSum += vx;
        vyWetSum += vy;
      }
      pushAccum(rootSatAcc, computeCellRootZoneSaturation(arena, idx));
      pushAccum(cumInfilAcc, cumInfil[idx] ?? 0);
      pushAccum(infilRateAcc, computeCellInfiltrationRateMmPerHr(arena, idx));

      const lu = landuseId[idx] ?? 0;
      if (lu < luCounts.length) luCounts[lu] = (luCounts[lu] ?? 0) + 1;

      evalCellGroundwaterKernel(arena, idx, gwSlot);
      if (gwSlot.depthM !== NO_DEPTH_SENTINEL) pushAccum(gwAcc, gwSlot.depthM);
      if (gwSlot.perched !== 0) perchedCount++;

      const br = computeCellBedrockDepth(arena, idx);
      if (br !== NO_DEPTH_SENTINEL) pushAccum(bedrockAcc, br);
    }
  }

  const dominantLanduse = argMaxUint32(luCounts).id;
  const wetCount = wetDepthAcc.count;
  const topDepthPerCell = new Float32Array(count);
  const layers: ColumnLayerSummary[] = [];

  for (let l = 0; l < nLayers; l++) {
    matCounts.fill(0);
    const topAcc = makeAccum(), thickAcc = makeAccum(), satAcc = makeAccum();
    let logKsSum = 0, zeroKsCount = 0, localPos = 0;
    const layerBase = l * cellCount;

    for (let y = rect.y0; y <= rect.y1; y++) {
      const rowOff = y * nx;
      for (let x = rect.x0; x <= rect.x1; x++) {
        const idx = layerBase + rowOff + x;
        const topDepth = topDepthPerCell[localPos]!;
        const dz = layerDz[idx] ?? 0;
        topDepthPerCell[localPos++] = topDepth + (dz > 0 ? dz : 0);
        const phi = layerPorosity[idx] ?? 0;
        const sat = phi > 0 ? Math.max(0, Math.min(1, (layerTheta[idx] ?? 0) / phi)) : 0;
        const matId = layerMatId[idx] ?? 0;
        const ks = layerKs[idx] ?? 0;
        if (matId < matCounts.length) matCounts[matId] = (matCounts[matId] ?? 0) + 1;
        pushAccum(topAcc, topDepth);
        pushAccum(thickAcc, dz);
        pushAccum(satAcc, sat);
        if (ks > 0) logKsSum += Math.log(ks);
        else zeroKsCount++;
      }
    }

    const dom = argMaxUint32(matCounts);
    layers.push({
      index: l,
      dominantMaterialId: dom.id,
      dominantFraction: count > 0 ? dom.count / count : 1,
      topDepthM: finishAccum(topAcc),
      thicknessM: finishAccum(thickAcc),
      saturation: finishAccum(satAcc),
      ksGeoMeanMs: zeroKsCount > 0 ? 0 : Math.exp(logKsSum / count),
    });
  }

  return {
    rect,
    cellCount: count,
    areaM2,
    surface: {
      elevationM: finishAccum(elevAcc),
      waterDepthM: finishAccum(depthAcc),
      speedMs: finishAccum(speedAcc),
      velocityXMs: wetCount > 0 ? vxWetSum / wetCount : 0,
      velocityYMs: wetCount > 0 ? vyWetSum / wetCount : 0,
      wetFraction: count > 0 ? wetCount / count : 0,
      wetWaterDepthM: finishOpt(wetDepthAcc),
      wetSpeedMs: finishOpt(wetSpeedAcc),
      snowSweM: finishAccum(snowAcc),
      dominantLanduse,
    },
    layers,
    rootZoneSaturation: finishAccum(rootSatAcc),
    groundwaterDepthM: finishOpt(gwAcc),
    perchedFraction: count > 0 ? perchedCount / count : 0,
    bedrockDepthM: finishOpt(bedrockAcc),
    cumInfiltrationM: finishAccum(cumInfilAcc),
    infiltrationRateMmPerHr: finishAccum(infilRateAcc),
  };
}
