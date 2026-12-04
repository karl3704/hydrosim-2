/**
 * Polygon → cell mask rasterization for free map shapes (Session 25.1).
 * Pure, allocation-light and deterministic, so the wizard preview, the online cut-out and the tests agree.
 */
export type PolygonPoint = readonly [number, number];

/** Signed area (shoelace) of a closed polygon; |area| < tiny means degenerate. */
export function polygonArea(poly: readonly PolygonPoint[]): number {
  let a = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    a += (poly[j]![0] + poly[i]![0]) * (poly[j]![1] - poly[i]![1]);
  }
  return a / 2;
}

/**
 * Rasterizes a polygon given in CELL units (x in [0, nx], y in [0, ny], y down) into a 0/1 mask.
 * A cell is inside when its centre lies inside the polygon (even-odd rule, scanline per row).
 */
export function rasterizePolygonMask(nx: number, ny: number, poly: readonly PolygonPoint[]): Uint8Array {
  const mask = new Uint8Array(nx * ny);
  if (poly.length < 3) return mask;
  const xs: number[] = [];
  for (let y = 0; y < ny; y++) {
    const cy = y + 0.5;
    xs.length = 0;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i]!;
      const [xj, yj] = poly[j]!;
      if ((yi > cy) === (yj > cy)) continue;
      xs.push(xi + ((cy - yi) / (yj - yi)) * (xj - xi));
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      // cells whose centre x + 0.5 lies in [xs[k], xs[k+1])
      const x0 = Math.max(0, Math.ceil(xs[k]! - 0.5));
      const x1 = Math.min(nx - 1, Math.ceil(xs[k + 1]! - 0.5) - 1);
      if (x1 >= x0) mask.fill(1, y * nx + x0, y * nx + x1 + 1);
    }
  }
  return mask;
}

/** Converts a polygon in normalized map coordinates ([0..1] × [0..1], y down) to cell units. */
export function normalizedToCellPolygon(poly: readonly PolygonPoint[], nx: number, ny: number): PolygonPoint[] {
  return poly.map(([u, v]) => [Math.min(1, Math.max(0, u)) * nx, Math.min(1, Math.max(0, v)) * ny] as const);
}

export function countMaskCells(mask: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < mask.length; i++) n += mask[i]!;
  return n;
}

/**
 * Thins a freehand stroke: keeps points at least `minStep` apart, then Ramer–Douglas–Peucker with `tolerance`.
 * Units are whatever the caller uses (normalized or pixels). Returns at most `maxPoints` points.
 */
export function simplifyStroke(
  points: readonly PolygonPoint[], minStep: number, tolerance: number, maxPoints = 200,
): PolygonPoint[] {
  const thinned: PolygonPoint[] = [];
  for (const p of points) {
    const last = thinned[thinned.length - 1];
    if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) >= minStep) thinned.push(p);
  }
  if (thinned.length < 3) return thinned;
  const keep = new Uint8Array(thinned.length);
  const last = thinned.length - 1;
  // Closed strokes end where they began: split at the point farthest from the start so RDP never sees a zero-length base.
  let far = 0; let farD = -1;
  for (let i = 1; i < last; i++) {
    const d = Math.hypot(thinned[i]![0] - thinned[0]![0], thinned[i]![1] - thinned[0]![1]);
    if (d > farD) { farD = d; far = i; }
  }
  keep[0] = 1; keep[last] = 1; keep[far] = 1;
  const stack: Array<[number, number]> = [[0, far], [far, last]];
  while (stack.length > 0) {
    const [a, b] = stack.pop()!;
    const [ax, ay] = thinned[a]!; const [bx, by] = thinned[b]!;
    const len = Math.hypot(bx - ax, by - ay) || 1e-12;
    let best = -1; let bestD = tolerance;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = thinned[i]!;
      const d = Math.abs((bx - ax) * (ay - py) - (ax - px) * (by - ay)) / len;
      if (d > bestD) { bestD = d; best = i; }
    }
    if (best > 0) { keep[best] = 1; stack.push([a, best], [best, b]); }
  }
  let out = thinned.filter((_, i) => keep[i] === 1);
  if (out.length > maxPoints) {
    const step = out.length / maxPoints;
    out = Array.from({ length: maxPoints }, (_, i) => out[Math.floor(i * step)]!);
  }
  return out;
}
