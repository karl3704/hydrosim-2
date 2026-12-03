import { sampleElevationBilinear, type TerrainGridMetrics } from './terrainMath';

export type BarrierVisualKind =
  | 'levee'
  | 'floodwall'
  | 'mobile_barrier'
  | 'mobile_barrier_retracted'
  | 'spillway_sill';

export interface BarrierSegmentSpec {
  readonly axis: 'x' | 'y';
  readonly x: number;
  readonly y: number;
  readonly crestM: number;
  readonly kind?: BarrierVisualKind;
  readonly defenceId?: string;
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

/** Honest 1.0x true crest height so overtopping water visibly touches the real crest. */
export const BARRIER_VISUAL_HEIGHT_SCALE = 1.0;

/** Freeboard threshold below which a levee/wall segment renders as a concrete spillway sill. */
export const SPILLWAY_SILL_MAX_FREEBOARD_M = 0.25;

/** Classifies low-freeboard (< 0.25 m) levee/wall faces as concrete spillway sills. */
export function classifyBarrierFreeboardKind(
  baseKind: BarrierVisualKind,
  freeboardM: number,
): BarrierVisualKind {
  if (
    (baseKind === 'levee' || baseKind === 'floodwall') &&
    Number.isFinite(freeboardM) &&
    freeboardM > 0.01 &&
    freeboardM < SPILLWAY_SILL_MAX_FREEBOARD_M
  ) {
    return 'spillway_sill';
  }
  return baseKind;
}

/** Computes max adjacent cell bed elevation across a sub-grid barrier face. */
export function sampleBarrierBankElevationM(
  elevation: Float32Array,
  nx: number,
  ny: number,
  axis: 'x' | 'y',
  x: number,
  y: number,
): number {
  if (elevation.length < nx * ny) return 0;
  if (axis === 'x') {
    const cy = Math.max(0, Math.min(ny - 1, y));
    const xL = Math.max(0, Math.min(nx - 1, x - 1));
    const xR = Math.max(0, Math.min(nx - 1, x));
    return Math.max(elevation[cy * nx + xL] ?? 0, elevation[cy * nx + xR] ?? 0);
  }
  const cx = Math.max(0, Math.min(nx - 1, x));
  const yN = Math.max(0, Math.min(ny - 1, y - 1));
  const yS = Math.max(0, Math.min(ny - 1, y));
  return Math.max(elevation[yN * nx + cx] ?? 0, elevation[yS * nx + cx] ?? 0);
}

/** Places sub-grid flood defence segments aligned to exact cell faces at true 1.0x crest elevation. */
export function computeBarrierPlacements(
  elevation: Float32Array,
  metrics: TerrainGridMetrics,
  barriers: readonly BarrierSegmentSpec[],
): BarrierInstanceTransform[] {
  const cellCount = metrics.nx * metrics.ny;
  if (barriers.length === 0 || elevation.length < cellCount) return [];

  const out: BarrierInstanceTransform[] = [];
  const embedM = 0.25 * metrics.verticalExaggeration;
  const sillEmbedM = 0.18 * metrics.verticalExaggeration;
  const mapSpan = Math.max(metrics.widthM, metrics.depthM);
  const minLeveeW = Math.max(metrics.dx * 2.4, mapSpan * 0.012);
  const minWallW = Math.max(metrics.dx * 1.65, mapSpan * 0.0085);
  const minSillW = Math.max(metrics.dx * 2.3, mapSpan * 0.011);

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
    const bankZ = sampleBarrierBankElevationM(elevation, metrics.nx, metrics.ny, b.axis, b.x, b.y);
    const baseKind: BarrierVisualKind = b.kind ?? 'floodwall';
    const isRetracted = baseKind === 'mobile_barrier_retracted';
    const freeboardM = b.crestM - bankZ;
    const kind = isRetracted ? baseKind : classifyBarrierFreeboardKind(baseKind, freeboardM);

    const rawAboveM = b.crestM * metrics.verticalExaggeration - groundY;
    if (!isRetracted && rawAboveM <= 0.01) continue;

    const crestY = isRetracted
      ? groundY + 0.35 * metrics.verticalExaggeration
      : groundY + rawAboveM * BARRIER_VISUAL_HEIGHT_SCALE;
    const baseY = groundY - (kind === 'spillway_sill' ? sillEmbedM : embedM);
    const heightM = Math.max(0.05, crestY - baseY);

    let widthM: number;
    if (kind === 'levee') {
      // Realistic earthen embankment (1:1.5 - 1:1.8 side slopes + legible crown path)
      widthM = Math.max(minLeveeW, rawAboveM * 3.4 + 1.4);
    } else if (kind === 'spillway_sill') {
      widthM = minSillW;
    } else if (isRetracted) {
      widthM = minWallW * 0.85;
    } else {
      widthM = minWallW;
    }

    out.push({
      kind,
      ...(b.defenceId ? { defenceId: b.defenceId } : {}),
      x: wx,
      baseY,
      crestY,
      z: wz,
      rotationY,
      lengthM: metrics.dx * 1.05,
      heightM,
      widthM,
    });
  }
  return out;
}
