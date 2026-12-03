import { type Season } from '../core/state/vegetationSpecs';
import {
  computeFoliageColorHex,
  computeTreeDimensions,
  computeTrunkColorHex,
  getTreeCanopyKind,
  RENDER_VEG_IDS,
  type TreeCanopyKind,
} from './proceduralAssets';
import { cellToWorldXZ, sampleElevationBilinear, type TerrainGridMetrics } from './terrainMath';

export type BarrierVisualKind = 'levee' | 'floodwall' | 'mobile_barrier' | 'mobile_barrier_retracted';

export interface BarrierSegmentSpec {
  readonly axis: 'x' | 'y';
  readonly x: number;
  readonly y: number;
  readonly crestM: number;
  readonly kind?: BarrierVisualKind;
  readonly defenceId?: string;
}

export interface GaugeMarkerSpec {
  readonly id: string;
  readonly labelKey: string;
  readonly cellsA: readonly [number, number];
  readonly cellsB: readonly [number, number];
}

export interface TreeInstanceTransform {
  readonly cellIndex: number;
  readonly kind: TreeCanopyKind;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly rotationY: number;
  readonly trunkHeightM: number;
  readonly trunkRadiusM: number;
  readonly canopyScaleXZ: number;
  readonly canopyScaleY: number;
  readonly hasTrunk: boolean;
  readonly foliageColorHex: number;
  readonly trunkColorHex: number;
}

export interface BarrierInstanceTransform {
  readonly kind: BarrierVisualKind;
  readonly defenceId?: string;
  readonly x: number;
  readonly baseY: number;
  readonly crestY: number;
  readonly z: number;
  readonly rotationY: number;
  readonly lengthM: number;
  readonly heightM: number;
  readonly widthM: number;
}

export interface GaugePostTransform {
  readonly gaugeId: string;
  readonly x: number;
  readonly groundY: number;
  readonly z: number;
  readonly heightM: number;
  readonly widthM: number;
}

export interface GaugeBeamTransform {
  readonly gaugeId: string;
  readonly start: readonly [number, number, number];
  readonly end: readonly [number, number, number];
  readonly lengthM: number;
  readonly thicknessM: number;
}

/** Deterministic integer hash mapping (cx, cy, salt) -> [0, 1). */
export function deterministicCellHash01(cx: number, cy: number, salt: number): number {
  let h = (Math.imul(cx, 374761393) + Math.imul(cy, 668265263) + Math.imul(salt, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h = h ^ (h >>> 16);
  return (h >>> 0) / 4294967296;
}

function defaultAgeForVegType(vegType: number): number {
  if (vegType === RENDER_VEG_IDS.DECIDUOUS_FOREST) return 24;
  if (vegType === RENDER_VEG_IDS.CONIFEROUS_FOREST) return 28;
  return 6;
}

/**
 * Selects and places procedural trees across woody cells using deterministic stratified thinning
 * so total instances NEVER exceed maxTrees while maintaining even spatial distribution.
 */
export function computeTreePlacements(
  elevation: Float32Array,
  vegType: Uint8Array,
  vegAge: Float32Array | null,
  metrics: TerrainGridMetrics,
  season: Season,
  maxTrees: number,
): TreeInstanceTransform[] {
  const budget = Math.max(0, Math.floor(maxTrees));
  const cellCount = metrics.nx * metrics.ny;
  if (budget === 0 || elevation.length < cellCount || vegType.length < cellCount) return [];

  const candidates: number[] = [];
  for (let i = 0; i < cellCount; i++) {
    if (getTreeCanopyKind(vegType[i]!) !== null) candidates.push(i);
  }
  if (candidates.length === 0) return [];

  const count = Math.min(candidates.length, budget);
  const stride = candidates.length / count;
  const out: TreeInstanceTransform[] = new Array(count);
  const hasAge = vegAge !== null && vegAge.length === cellCount;
  const maxJitter = metrics.dx * 0.46;

  for (let k = 0; k < count; k++) {
    let candIdx: number;
    if (count === candidates.length) {
      candIdx = k;
    } else {
      const jitterFrac = deterministicCellHash01(k, count, 17);
      candIdx = Math.min(candidates.length - 1, Math.floor((k + jitterFrac) * stride));
    }
    const cellIdx = candidates[candIdx]!;
    const cx = cellIdx % metrics.nx;
    const cy = Math.floor(cellIdx / metrics.nx);
    const vt = vegType[cellIdx]!;
    const kind = getTreeCanopyKind(vt)!;

    const hX = deterministicCellHash01(cx, cy, 1);
    const hZ = deterministicCellHash01(cx, cy, 2);
    const hSize = deterministicCellHash01(cx, cy, 3);
    const hColor = deterministicCellHash01(cx, cy, 4);
    const hRot = deterministicCellHash01(cx, cy, 5);

    const [baseX, baseZ] = cellToWorldXZ(metrics, cx, cy);
    const wx = Math.max(-metrics.halfW, Math.min(metrics.halfW, baseX + (hX * 2 - 1) * maxJitter));
    const wz = Math.max(-metrics.halfD, Math.min(metrics.halfD, baseZ + (hZ * 2 - 1) * maxJitter));
    const groundY = sampleElevationBilinear(elevation, metrics, wx, wz);

    const age = hasAge ? vegAge[cellIdx]! : defaultAgeForVegType(vt);
    const dims = computeTreeDimensions(vt, age, season, hSize);

    out[k] = {
      cellIndex: cellIdx,
      kind,
      x: wx,
      y: groundY,
      z: wz,
      rotationY: hRot * Math.PI * 2,
      trunkHeightM: dims.heightM,
      trunkRadiusM: dims.radiusM,
      canopyScaleXZ: dims.canopyScaleXZ,
      canopyScaleY: dims.canopyScaleY,
      hasTrunk: dims.hasTrunk,
      foliageColorHex: computeFoliageColorHex(vt, season, hColor),
      trunkColorHex: computeTrunkColorHex(hColor),
    };
  }
  return out;
}

/** Visual vertical crest exaggeration for flood defences so 1–2 m walls remain legible from overview (P1-5). */
export const BARRIER_VISUAL_HEIGHT_SCALE = 1.5;

/** Places sub-grid levee / floodwall barrier segments aligned to exact cell faces & terrain elevations. */
export function computeBarrierPlacements(
  elevation: Float32Array,
  metrics: TerrainGridMetrics,
  barriers: readonly BarrierSegmentSpec[],
): BarrierInstanceTransform[] {
  const cellCount = metrics.nx * metrics.ny;
  if (barriers.length === 0 || elevation.length < cellCount) return [];

  const out: BarrierInstanceTransform[] = [];
  const embedM = 0.22 * metrics.verticalExaggeration;
  const mapSpan = Math.max(metrics.widthM, metrics.depthM);
  const minLeveeW = Math.max(metrics.dx * 1.4, mapSpan * 0.008);
  const minWallW = Math.max(metrics.dx * 1.15, mapSpan * 0.006);

  for (const b of barriers) {
    if (!Number.isFinite(b.crestM)) continue;
    let wx: number;
    let wz: number;
    let rotationY: number;

    if (b.axis === 'x') {
      if (b.x < 0 || b.x > metrics.nx || b.y < 0 || b.y >= metrics.ny) continue;
      wx = b.x * metrics.dx - metrics.halfW;
      wz = (b.y + 0.5) * metrics.dx - metrics.halfD;
      rotationY = Math.PI * 0.5;
    } else {
      if (b.x < 0 || b.x >= metrics.nx || b.y < 0 || b.y > metrics.ny) continue;
      wx = (b.x + 0.5) * metrics.dx - metrics.halfW;
      wz = b.y * metrics.dx - metrics.halfD;
      rotationY = 0;
    }

    const groundY = sampleElevationBilinear(elevation, metrics, wx, wz);
    const kind: BarrierVisualKind = b.kind ?? 'floodwall';
    const isRetracted = kind === 'mobile_barrier_retracted';
    const rawAboveM = b.crestM * metrics.verticalExaggeration - groundY;
    if (!isRetracted && rawAboveM <= 0.02) continue;

    const crestY = isRetracted
      ? groundY + 0.45 * metrics.verticalExaggeration
      : groundY + rawAboveM * BARRIER_VISUAL_HEIGHT_SCALE;
    const baseY = groundY - embedM;
    const heightM = crestY - baseY;
    const widthM = kind === 'levee'
      ? Math.max(minLeveeW, heightM * 1.15)
      : minWallW;

    out.push({
      kind,
      ...(b.defenceId ? { defenceId: b.defenceId } : {}),
      x: wx, baseY, crestY, z: wz, rotationY, lengthM: metrics.dx * 1.05, heightM, widthM,
    });
  }
  return out;
}

/** Places virtual gauging station bankside posts and transect beams seated on terrain elevations. */
export function computeGaugePlacements(
  elevation: Float32Array,
  metrics: TerrainGridMetrics,
  gauges: readonly GaugeMarkerSpec[],
): { readonly posts: GaugePostTransform[]; readonly beams: GaugeBeamTransform[] } {
  const cellCount = metrics.nx * metrics.ny;
  if (gauges.length === 0 || elevation.length < cellCount) return { posts: [], beams: [] };

  const posts: GaugePostTransform[] = [];
  const beams: GaugeBeamTransform[] = [];
  const postHeightM = Math.max(2.2, metrics.dx * 1.4) * metrics.verticalExaggeration;
  const postWidthM = Math.max(0.45, metrics.dx * 0.35);
  const beamThicknessM = Math.max(0.18, metrics.dx * 0.12);

  for (const g of gauges) {
    const ax = Math.max(0, Math.min(metrics.nx - 1, Math.round(g.cellsA[0])));
    const ay = Math.max(0, Math.min(metrics.ny - 1, Math.round(g.cellsA[1])));
    const bx = Math.max(0, Math.min(metrics.nx - 1, Math.round(g.cellsB[0])));
    const by = Math.max(0, Math.min(metrics.ny - 1, Math.round(g.cellsB[1])));

    const [wxA, wzA] = cellToWorldXZ(metrics, ax, ay);
    const groundYA = sampleElevationBilinear(elevation, metrics, wxA, wzA);
    posts.push({ gaugeId: g.id, x: wxA, groundY: groundYA, z: wzA, heightM: postHeightM, widthM: postWidthM });

    if (ax !== bx || ay !== by) {
      const [wxB, wzB] = cellToWorldXZ(metrics, bx, by);
      const groundYB = sampleElevationBilinear(elevation, metrics, wxB, wzB);
      posts.push({ gaugeId: g.id, x: wxB, groundY: groundYB, z: wzB, heightM: postHeightM, widthM: postWidthM });

      const start: [number, number, number] = [wxA, groundYA + postHeightM * 0.88, wzA];
      const end: [number, number, number] = [wxB, groundYB + postHeightM * 0.88, wzB];
      const lengthM = Math.hypot(end[0] - start[0], end[1] - start[1], end[2] - start[2]);
      if (lengthM > 1e-3) {
        beams.push({ gaugeId: g.id, start, end, lengthM, thicknessM: beamThicknessM });
      }
    }
  }
  return { posts, beams };
}
