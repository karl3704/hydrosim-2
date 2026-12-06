import { type GeoBbox } from './geoBbox';
import { projectLonLatToGrid } from './osmGeometry';
import { type LonLatPoint } from './osmParser';

/**
 * OSM building ring (lon/lat) → simplified outline in grid metres for `BuildingRecordV1.outlineM`
 * (visual only; physics stays on cells). Douglas–Peucker keeps the shape within `tolM` of the source,
 * the vertex cap keeps scenario files small with thousands of buildings, coordinates are rounded to 0.1 m.
 */

export const OUTLINE_TOLERANCE_M = 0.35;
export const OUTLINE_MAX_VERTICES = 32;
/** Outlines below this area [m²] are not worth storing (the cell footprint is drawn instead). */
export const OUTLINE_MIN_AREA_M2 = 4;

type Pt = readonly [number, number];

function signedArea(ring: readonly Pt[]): number {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    a += ring[j]![0] * ring[i]![1] - ring[i]![0] * ring[j]![1];
  }
  return a / 2;
}

function segDist(p: Pt, a: Pt, b: Pt): number {
  const vx = b[0] - a[0];
  const vy = b[1] - a[1];
  const len2 = vx * vx + vy * vy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / len2)) : 0;
  return Math.hypot(p[0] - (a[0] + t * vx), p[1] - (a[1] + t * vy));
}

function douglasPeucker(pts: readonly Pt[], first: number, last: number, tol: number, keep: Uint8Array): void {
  let maxD = -1;
  let idx = -1;
  for (let i = first + 1; i < last; i++) {
    const d = segDist(pts[i]!, pts[first]!, pts[last]!);
    if (d > maxD) { maxD = d; idx = i; }
  }
  if (idx >= 0 && maxD > tol) {
    keep[idx] = 1;
    douglasPeucker(pts, first, idx, tol, keep);
    douglasPeucker(pts, idx, last, tol, keep);
  }
}

/** Simplifies an open ring (no repeated closing point) with Douglas–Peucker anchored at its farthest pair. */
export function simplifyRing(ring: readonly Pt[], tol: number): Pt[] {
  if (ring.length <= 3) return [...ring];
  // Anchor at vertex 0 and the vertex farthest from it, so both halves are open polylines.
  let far = 1;
  let farD = -1;
  for (let i = 1; i < ring.length; i++) {
    const d = Math.hypot(ring[i]![0] - ring[0]![0], ring[i]![1] - ring[0]![1]);
    if (d > farD) { farD = d; far = i; }
  }
  const closed = [...ring, ring[0]!];
  const keep = new Uint8Array(closed.length);
  keep[0] = 1; keep[far] = 1; keep[closed.length - 1] = 1;
  douglasPeucker(closed, 0, far, tol, keep);
  douglasPeucker(closed, far, closed.length - 1, tol, keep);
  const out: Pt[] = [];
  for (let i = 0; i < closed.length - 1; i++) if (keep[i]) out.push(closed[i]!);
  return out;
}

/**
 * Projects a lon/lat ring onto the grid and returns the simplified outline in grid metres, or `null`
 * when it is degenerate (fewer than 3 vertices or smaller than `OUTLINE_MIN_AREA_M2`).
 */
export function outlineFromLonLatRing(
  ring: readonly LonLatPoint[], bbox: GeoBbox, nx: number, ny: number, cellSizeM: number,
): Array<readonly [number, number]> | null {
  const pts: Pt[] = [];
  for (const p of ring) {
    const [gx, gy] = projectLonLatToGrid(p, bbox, nx, ny);
    const q: Pt = [gx * cellSizeM, gy * cellSizeM];
    const prev = pts[pts.length - 1];
    if (prev && Math.hypot(q[0] - prev[0], q[1] - prev[1]) < 0.05) continue;
    pts.push(q);
  }
  while (pts.length > 1 && Math.hypot(pts[0]![0] - pts[pts.length - 1]![0], pts[0]![1] - pts[pts.length - 1]![1]) < 0.05) pts.pop();
  if (pts.length < 3 || Math.abs(signedArea(pts)) < OUTLINE_MIN_AREA_M2) return null;

  let tol = OUTLINE_TOLERANCE_M;
  let simple = simplifyRing(pts, tol);
  while (simple.length > OUTLINE_MAX_VERTICES) {
    tol *= 1.6;
    simple = simplifyRing(pts, tol);
  }
  const rounded = simple.map((p) => [Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10] as const);
  if (rounded.length < 3 || Math.abs(signedArea(rounded)) < OUTLINE_MIN_AREA_M2) return null;
  return rounded;
}

/** Real building height rounded to 0.1 m, or `undefined` when the source has none or it is implausible. */
export function roundBuildingHeightM(heightM: number | undefined): number | undefined {
  if (heightM === undefined || !Number.isFinite(heightM) || heightM <= 0) return undefined;
  return Math.round(Math.min(heightM, 300) * 10) / 10;
}
