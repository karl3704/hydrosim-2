import { type GridConfig } from '../core/state/arena';

/** Limits for the optional visual building fields (Session 28.2). */
export const BUILDING_OUTLINE_MAX_VERTICES = 256;
export const BUILDING_MAX_HEIGHT_M = 1000;

/**
 * Validates the optional, visual-only `outlineM` / `heightM` of a `BuildingRecordV1`. Files without them
 * (all files before Session 28.2) pass unchanged. Outline points may lie up to one map width outside the
 * rectangle (a building cut by the map edge keeps its real shape; the renderer clips it).
 */
export function validateBuildingVisuals(b: Record<string, unknown>, i: number, grid: GridConfig): void {
  const field = `v2Data.buildings[${i}]`;
  if (b.heightM !== undefined) {
    if (typeof b.heightM !== 'number' || !Number.isFinite(b.heightM) || b.heightM <= 0 || b.heightM > BUILDING_MAX_HEIGHT_M) {
      throw new RangeError(`${field}.heightM must be in (0, ${BUILDING_MAX_HEIGHT_M}] m.`);
    }
  }
  if (b.outlineM === undefined) return;
  const ring = b.outlineM;
  if (!Array.isArray(ring) || ring.length < 3 || ring.length > BUILDING_OUTLINE_MAX_VERTICES) {
    throw new TypeError(`${field}.outlineM must be an array of 3..${BUILDING_OUTLINE_MAX_VERTICES} [x, y] points.`);
  }
  const w = grid.nx * grid.dx;
  const h = grid.ny * grid.dx;
  for (let j = 0; j < ring.length; j++) {
    const p: unknown = ring[j];
    if (!Array.isArray(p) || p.length !== 2) throw new TypeError(`${field}.outlineM[${j}] must be an [x, y] pair.`);
    const [x, y] = p as unknown[];
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y) ||
      x < -w || x > 2 * w || y < -h || y > 2 * h) {
      throw new RangeError(`${field}.outlineM[${j}] must be finite metres near the map.`);
    }
  }
}
