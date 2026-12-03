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

/** Freeboard threshold below which a lowered levee/wall notch renders as a concrete spillway sill. */
export const SPILLWAY_SILL_MAX_FREEBOARD_M = 0.25;

/** Minimum crest drop below the same structure's median crest required to classify a spillway sill (P2-1). */
export const SPILLWAY_SILL_MIN_CREST_DROP_M = 0.20;

/**
 * Classifies a levee/wall face as `spillway_sill` only when its freeboard is < 0.25 m AND
 * its crest sits >= 0.20 m below the median crest of the same structure (prevents hillside
 * flank tapers on flat-crested check-dams or tied-in levees from turning into false sills).
 */
export function classifyBarrierFreeboardKind(
  baseKind: BarrierVisualKind,
  freeboardM: number,
  crestM?: number,
  structureMedianCrestM?: number,
): BarrierVisualKind {
  if (
    (baseKind === 'levee' || baseKind === 'floodwall') &&
    Number.isFinite(freeboardM) &&
    freeboardM > 0.01 &&
    freeboardM < SPILLWAY_SILL_MAX_FREEBOARD_M
  ) {
    if (crestM !== undefined && structureMedianCrestM !== undefined && Number.isFinite(structureMedianCrestM)) {
      return crestM <= structureMedianCrestM - SPILLWAY_SILL_MIN_CREST_DROP_M ? 'spillway_sill' : baseKind;
    }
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

function medianOf(values: number[]): number {
  if (values.length === 0) return Number.NaN;
  values.sort((a, b) => a - b);
  return values[values.length >> 1]!;
}

/** Computes median crest elevation per connected barrier structure (grouped by defenceId or adjacency). */
function computeStructureMedianCrests(barriers: readonly BarrierSegmentSpec[]): Float64Array {
  const n = barriers.length;
  const medians = new Float64Array(n).fill(Number.NaN);
  const byDefenceId = new Map<string, number[]>();
  const ungrouped: number[] = [];

  for (let i = 0; i < n; i++) {
    const b = barriers[i]!;
    if (!Number.isFinite(b.crestM)) continue;
    if (b.defenceId) {
      let arr = byDefenceId.get(b.defenceId);
      if (!arr) { arr = []; byDefenceId.set(b.defenceId, arr); }
      arr.push(i);
    } else {
      ungrouped.push(i);
    }
  }

  for (const idxs of byDefenceId.values()) {
    const med = medianOf(idxs.map((i) => barriers[i]!.crestM));
    for (const i of idxs) medians[i] = med;
  }

  if (ungrouped.length > 0) {
    const cellToIdxs = new Map<string, number[]>();
    for (const i of ungrouped) {
      const b = barriers[i]!;
      const k = `${b.x},${b.y}`;
      let list = cellToIdxs.get(k);
      if (!list) { list = []; cellToIdxs.set(k, list); }
      list.push(i);
    }
    const visited = new Uint8Array(n);
    const queue: number[] = [];
    for (const start of ungrouped) {
      if (visited[start]) continue;
      const comp: number[] = [];
      const baseKind = barriers[start]!.kind === 'spillway_sill' ? 'levee' : (barriers[start]!.kind ?? 'floodwall');
      visited[start] = 1;
      queue.length = 0;
      queue.push(start);
      while (queue.length > 0) {
        const cur = queue.pop()!;
        comp.push(cur);
        const cb = barriers[cur]!;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nbs = cellToIdxs.get(`${cb.x + dx},${cb.y + dy}`);
            if (!nbs) continue;
            for (const nb of nbs) {
              if (visited[nb]) continue;
              const nbKind = barriers[nb]!.kind === 'spillway_sill' ? 'levee' : (barriers[nb]!.kind ?? 'floodwall');
              if (nbKind !== baseKind) continue;
              visited[nb] = 1;
              queue.push(nb);
            }
          }
        }
      }
      const med = medianOf(comp.map((i) => barriers[i]!.crestM));
      for (const i of comp) medians[i] = med;
    }
  }
  return medians;
}

/** Classifies barrier segment visual kinds using relative median-crest drop per connected structure. */
export function classifyBarrierSegments(
  barriers: readonly BarrierSegmentSpec[],
  elevation: Float32Array | null,
  nx: number,
  ny: number,
): BarrierSegmentSpec[] {
  if (barriers.length === 0) return [];
  const medians = computeStructureMedianCrests(barriers);
  const hasElev = elevation !== null && elevation.length >= nx * ny;
  return barriers.map((b, i) => {
    const baseKind: BarrierVisualKind = b.kind ?? 'floodwall';
    if (baseKind === 'mobile_barrier' || baseKind === 'mobile_barrier_retracted' || baseKind === 'spillway_sill') {
      return b;
    }
    const freeboard = hasElev
      ? b.crestM - sampleBarrierBankElevationM(elevation, nx, ny, b.axis, b.x, b.y)
      : Number.POSITIVE_INFINITY;
    const kind = classifyBarrierFreeboardKind(baseKind, freeboard, b.crestM, medians[i]);
    return kind === b.kind ? b : { ...b, kind };
  });
}

/** Places sub-grid flood defence segments aligned to exact cell faces at true 1.0x crest elevation. */
export function computeBarrierPlacements(
  elevation: Float32Array,
  metrics: TerrainGridMetrics,
  barriers: readonly BarrierSegmentSpec[],
): BarrierInstanceTransform[] {
  const cellCount = metrics.nx * metrics.ny;
  if (barriers.length === 0 || elevation.length < cellCount) return [];

  const medians = computeStructureMedianCrests(barriers);
  const out: BarrierInstanceTransform[] = [];
  const embedM = 0.25 * metrics.verticalExaggeration;
  const sillEmbedM = 0.18 * metrics.verticalExaggeration;
  const mapSpan = Math.max(metrics.widthM, metrics.depthM);
  const minLeveeW = Math.max(metrics.dx * 2.4, mapSpan * 0.012);
  const minWallW = Math.max(metrics.dx * 1.65, mapSpan * 0.0085);
  const minSillW = Math.max(metrics.dx * 2.3, mapSpan * 0.011);

  for (let i = 0; i < barriers.length; i++) {
    const b = barriers[i]!;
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
    const kind = isRetracted
      ? baseKind
      : classifyBarrierFreeboardKind(baseKind, freeboardM, b.crestM, medians[i]);

    const rawAboveM = b.crestM * metrics.verticalExaggeration - groundY;
    if (!isRetracted && rawAboveM <= 0.01) continue;

    const crestY = isRetracted ? groundY + 0.35 * metrics.verticalExaggeration : groundY + rawAboveM * BARRIER_VISUAL_HEIGHT_SCALE;
    const baseY = groundY - (kind === 'spillway_sill' ? sillEmbedM : embedM);
    const heightM = Math.max(0.05, crestY - baseY);
    const widthM =
      kind === 'levee' ? Math.max(minLeveeW, rawAboveM * 3.4 + 1.4)
      : kind === 'spillway_sill' ? minSillW
      : isRetracted ? minWallW * 0.85 : minWallW;

    out.push({
      kind,
      ...(b.defenceId ? { defenceId: b.defenceId } : {}),
      x: wx, baseY, crestY, z: wz, rotationY,
      lengthM: metrics.dx * 1.05, heightM, widthM,
    });
  }
  return out;
}
