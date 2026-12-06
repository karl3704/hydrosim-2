import { NO_BUILDING, type SimStateArena } from '../state/arena';
import { markCellActive } from '../state/tileMask';
import { GRAVITY, desingularizeVelocity } from '../swe/hllFlux';
import {
  BUILDING_OCCUPANCY_DEFAULTS,
  addBuildingToSystem,
  clearBuildingSystem,
  createBuildingSystem,
  excavateCollapsedCellarPit,
  getTotalCellarVolumeM3,
  recomposeBuildingPerimeterFaces,
  releaseCellarWaterToFootprint,
  removeBuildingFromSystem,
  resetBuildingSystem,
  type BuildingOccupancy,
  type BuildingOccupancyDefaults,
  type BuildingPerimeterFace,
  type BuildingSpec,
  type BuildingState,
  type BuildingStructuralState,
  type BuildingSystem,
} from './buildingRegistry';
import { validateBuildingSpecs } from './buildingValidation';
import { computeDepthAboveFloorM } from './buildingHazard';

export {
  BUILDING_OCCUPANCY_DEFAULTS,
  addBuildingToSystem,
  clearBuildingSystem,
  createBuildingSystem,
  getTotalCellarVolumeM3,
  removeBuildingFromSystem,
  resetBuildingSystem,
  validateBuildingSpecs,
  type BuildingOccupancy,
  type BuildingOccupancyDefaults,
  type BuildingPerimeterFace,
  type BuildingSpec,
  type BuildingState,
  type BuildingStructuralState,
  type BuildingSystem,
};

export interface StepBuildingsOptions {
  readonly simTimeSec?: number;
  readonly hCarry?: Float32Array | null;
  readonly hPrev?: Float32Array | null;
}

export interface StepBuildingsResult {
  readonly seepedVolumeM3: number;
  readonly releasedVolumeM3: number;
  readonly newlyCollapsedIds: readonly number[];
  readonly collapsedCount: number;
  readonly totalCellarVolumeM3: number;
  readonly terrainChanged: boolean;
}

const EMPTY_STEP_RESULT: StepBuildingsResult = Object.freeze({
  seepedVolumeM3: 0, releasedVolumeM3: 0, newlyCollapsedIds: [], collapsedCount: 0,
  totalCellarVolumeM3: 0, terrainChanged: false,
});

/** Evaluates Kurganov-Petrova velocity magnitude and structural flood load max(h*v, c_v*h*v^2). */
export function computeBuildingFloodLoad(
  depthM: number,
  qx: number,
  qy: number,
  velocitySquaredCoeff = 0.5,
): { speedMs: number; load: number } {
  if (depthM <= 0) return { speedMs: 0, load: 0 };
  const u = desingularizeVelocity(depthM, qx);
  const v = desingularizeVelocity(depthM, qy);
  const speedMs = Math.hypot(u, v);
  const hv = depthM * speedMs;
  return { speedMs, load: Math.max(hv, velocitySquaredCoeff * hv * speedMs) };
}

/**
 * Conservatively routes roof rain/meltwater from intact building footprints onto adjacent
 * non-building exterior gutter cells so water does not artificially pond behind roof walls (P2-2).
 */
function routeRoofRunoffConservatively(
  arena: SimStateArena, b: BuildingState, hCarry: Float32Array | null, hPrev: Float32Array | null,
): void {
  const { h, qx, qy, buildingId } = arena;
  const useCarry = hCarry !== null && hPrev !== null;
  let totalRoofDepthM = 0;
  for (let i = 0; i < b.footprintIndices.length; i++) {
    const idx = b.footprintIndices[i]!;
    const hCur = h[idx] ?? 0;
    const hC = useCarry && hCur === (hPrev[idx] ?? 0) ? (hCarry[idx] ?? 0) : 0;
    const hExact = hCur + hC;
    if (hExact > 0) totalRoofDepthM += hExact;
  }
  if (totalRoofDepthM <= 0) return;

  const gutterCells: number[] = [];
  for (let i = 0; i < b.perimeterFaces.length; i++) {
    const outIdx = b.perimeterFaces[i]!.outsideCellIndex;
    if ((buildingId[outIdx] ?? NO_BUILDING) === NO_BUILDING) gutterCells.push(outIdx);
  }
  if (gutterCells.length === 0) return;

  let drainedDepthSum = 0;
  for (let i = 0; i < b.footprintIndices.length; i++) {
    const idx = b.footprintIndices[i]!;
    const hCur = h[idx] ?? 0;
    const hC = useCarry && hCur === (hPrev[idx] ?? 0) ? (hCarry[idx] ?? 0) : 0;
    const hExact = hCur + hC;
    if (hExact <= 0) continue;
    drainedDepthSum += hExact;
    h[idx] = 0; qx[idx] = 0; qy[idx] = 0;
    if (useCarry) { hPrev[idx] = 0; hCarry[idx] = 0; }
  }
  if (drainedDepthSum <= 0) return;

  const nx = arena.config.nx;
  const nOut = gutterCells.length;
  if (useCarry) {
    const share = drainedDepthSum / nOut;
    for (let i = 0; i < nOut; i++) {
      const outIdx = gutterCells[i]!;
      const hCur = h[outIdx] ?? 0;
      const hC = hCur === (hPrev[outIdx] ?? 0) ? (hCarry[outIdx] ?? 0) : 0;
      const hExact = hCur + hC + share;
      const hNext = Math.fround(hExact);
      h[outIdx] = hNext; hPrev[outIdx] = hNext; hCarry[outIdx] = hExact - hNext;
      markCellActive(arena, outIdx % nx, (outIdx - (outIdx % nx)) / nx, 'cardinal');
    }
  } else {
    let rem = drainedDepthSum;
    for (let i = 0; i < nOut; i++) {
      const outIdx = gutterCells[i]!;
      const share = i === nOut - 1 ? rem : rem / (nOut - i);
      const hCur = h[outIdx] ?? 0;
      const hNext = Math.fround(hCur + share);
      h[outIdx] = hNext;
      rem = Math.max(0, rem - (hNext - hCur));
      markCellActive(arena, outIdx % nx, (outIdx - (outIdx % nx)) / nx, 'cardinal');
    }
  }
}

function stepBuildingCellarSeepage(
  arena: SimStateArena, b: BuildingState, dtSec: number, hCarry: Float32Array | null, hPrev: Float32Array | null,
): number {
  if (dtSec <= 0 || b.cellarCapacityM3 <= 0 || b.cellarVolumeM3 >= b.cellarCapacityM3 || b.seepageCoeff <= 0) {
    return 0;
  }
  const { h, qx, qy } = arena;
  const dx = arena.config.dx;
  const cellArea = dx * dx;
  const useCarry = hCarry !== null && hPrev !== null;
  let seepedM3 = 0;

  for (const f of b.perimeterFaces) {
    const capRemM3 = b.cellarCapacityM3 - b.cellarVolumeM3;
    if (capRemM3 <= 0) break;
    const outIdx = f.outsideCellIndex;
    const hCur = h[outIdx] ?? 0;
    const hC = useCarry && hCur === (hPrev[outIdx] ?? 0) ? (hCarry[outIdx] ?? 0) : 0;
    const hExact = hCur + hC;
    const hAbove = hExact - b.sillHeightM;
    if (hAbove <= 0) continue;

    const reqM3 = b.seepageCoeff * dx * Math.sqrt(2 * GRAVITY * hAbove) * dtSec;
    const wantM3 = Math.min(reqM3, hAbove * cellArea, capRemM3);
    if (wantM3 <= 0) continue;

    const wantDh = wantM3 / cellArea;
    let actualDh: number;
    if (useCarry) {
      const hNewExact = Math.max(0, hExact - wantDh);
      actualDh = hExact - hNewExact;
      const hNext = hNewExact <= 0 ? 0 : Math.fround(hNewExact);
      h[outIdx] = hNext; hPrev[outIdx] = hNext; hCarry[outIdx] = hNewExact - hNext;
    } else {
      const hNext = Math.fround(Math.max(0, hCur - wantDh));
      actualDh = hCur - hNext;
      h[outIdx] = hNext;
    }
    if (actualDh <= 0) continue;

    const hNew = h[outIdx] ?? 0;
    const qxi = qx[outIdx] ?? 0;
    const qyi = qy[outIdx] ?? 0;
    if (hNew <= 0) {
      qx[outIdx] = 0; qy[outIdx] = 0;
    } else if ((qxi !== 0 || qyi !== 0) && hCur > 0 && hNew < hCur) {
      const ratio = hNew / hCur;
      qx[outIdx] = qxi * ratio; qy[outIdx] = qyi * ratio;
    }

    const actualM3 = actualDh * cellArea;
    b.cellarVolumeM3 += actualM3;
    seepedM3 += actualM3;
  }
  return seepedM3;
}

/** Evaluates structural h*v collapse (opening cellar as a pit), roof runoff, and cellar seepage. */
export function stepBuildings(
  arena: SimStateArena,
  system: BuildingSystem,
  dtSec: number,
  options: StepBuildingsOptions = {},
): StepBuildingsResult {
  if (!Number.isFinite(dtSec) || dtSec < 0) throw new RangeError(`dtSec must be finite and >= 0, got ${dtSec}.`);
  if (system.nx !== arena.config.nx || system.ny !== arena.config.ny) {
    throw new RangeError('BuildingSystem dimensions do not match SimStateArena.');
  }
  const hCarry = options.hCarry ?? null;
  const hPrev = options.hPrev ?? null;
  if ((hCarry !== null) !== (hPrev !== null)) {
    throw new RangeError('hCarry and hPrev must both be provided or both omitted.');
  }
  if (hCarry && hPrev && (hCarry.length !== arena.cellCount || hPrev.length !== arena.cellCount)) {
    throw new RangeError('hCarry/hPrev lengths do not match SimStateArena.cellCount.');
  }
  if (system.buildings.length === 0) return EMPTY_STEP_RESULT;

  const { z, h, qx, qy } = arena;
  const simTimeSec = options.simTimeSec ?? 0;
  let seepedVolumeM3 = 0;
  let releasedVolumeM3 = 0;
  let collapsedCount = 0;
  let terrainChanged = false;
  const newlyCollapsedIds: number[] = [];

  for (const b of system.buildings) {
    if (b.structuralState === 'collapsed') {
      collapsedCount++;
      for (let i = 0; i < b.footprintIndices.length; i++) {
        const idx = b.footprintIndices[i]!;
        const d = h[idx] ?? 0;
        if (d <= 0) continue;
        const depthAboveFloor = computeDepthAboveFloorM(z[idx] ?? 0, d, b.floorElevationM);
        if (depthAboveFloor > b.maxAdjacentDepthM) b.maxAdjacentDepthM = depthAboveFloor;
        const { speedMs } = computeBuildingFloodLoad(d, qx[idx] ?? 0, qy[idx] ?? 0, b.velocitySquaredCoeff);
        if (speedMs > b.maxAdjacentSpeedMs) b.maxAdjacentSpeedMs = speedMs;
      }
      continue;
    }

    routeRoofRunoffConservatively(arena, b, hCarry, hPrev);

    let stepMaxLoad = 0;
    for (const f of b.perimeterFaces) {
      const outIdx = f.outsideCellIndex;
      const d = h[outIdx] ?? 0;
      if (d <= 0) continue;
      const depthAboveFloor = computeDepthAboveFloorM(z[outIdx] ?? 0, d, b.floorElevationM);
      if (depthAboveFloor > b.maxAdjacentDepthM) b.maxAdjacentDepthM = depthAboveFloor;
      const { speedMs, load } = computeBuildingFloodLoad(d, qx[outIdx] ?? 0, qy[outIdx] ?? 0, b.velocitySquaredCoeff);
      if (speedMs > b.maxAdjacentSpeedMs) b.maxAdjacentSpeedMs = speedMs;
      if (load > stepMaxLoad) stepMaxLoad = load;
    }
    b.lastFloodLoad = stepMaxLoad;
    if (stepMaxLoad > b.maxFloodLoad) b.maxFloodLoad = stepMaxLoad;

    if (stepMaxLoad > b.resilienceThreshold) {
      b.structuralState = 'collapsed';
      b.collapsedAtSec = simTimeSec;
      recomposeBuildingPerimeterFaces(arena, system, b);
      if (excavateCollapsedCellarPit(arena, system, b)) terrainChanged = true;
      releasedVolumeM3 += releaseCellarWaterToFootprint(arena, b, hCarry, hPrev);
      newlyCollapsedIds.push(b.id);
      collapsedCount++;
      continue;
    }
    if (b.structuralState === 'intact' && stepMaxLoad >= b.resilienceThreshold * b.damageRatioThreshold) {
      b.structuralState = 'damaged';
    }
    seepedVolumeM3 += stepBuildingCellarSeepage(arena, b, dtSec, hCarry, hPrev);
  }

  return {
    seepedVolumeM3, releasedVolumeM3, newlyCollapsedIds, collapsedCount,
    totalCellarVolumeM3: getTotalCellarVolumeM3(system), terrainChanged,
  };
}
