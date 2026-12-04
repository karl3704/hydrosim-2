/**
 * In-browser catchment delineation from an elevation grid (Session 25.2, real catchments).
 *
 * Pipeline (all O(N) or O(N log N), deterministic, no allocations per cell):
 *  1. `fillDepressions` — Priority-Flood+ε (Barnes et al. 2014): every grid-border cell is an outlet, pits and flats
 *     are raised to their spill level plus a tiny ε gradient, so every interior cell has a strictly lower neighbour.
 *  2. `d8FlowDirections` — steepest descent to one of the 8 neighbours (diagonals weighted by √2).
 *  3. `flowAccumulation` — upstream cell count per cell (Kahn topological order, also returned for later passes).
 *  4. `upstreamMask` — every cell whose flow path passes the outlet = the catchment.
 *
 * Grids are row-major, y = north → south, index `y * nx + x`, matching `ScenarioFileV1` rasters.
 */

/** D8 neighbour offsets, clockwise from east. Direction code k ∈ 0..7; `NO_FLOW` = drains off the grid. */
export const D8_DX: readonly number[] = [1, 1, 0, -1, -1, -1, 0, 1];
export const D8_DY: readonly number[] = [0, 1, 1, 1, 0, -1, -1, -1];
export const NO_FLOW = -1;
const D8_DIST: readonly number[] = [1, Math.SQRT2, 1, Math.SQRT2, 1, Math.SQRT2, 1, Math.SQRT2];
/** Gradient step on raised flats [m]: invisible in the terrain (≤ 1 mm over 1000 flat cells), resolvable in Float64. */
export const FILL_EPSILON_M = 1e-6;

export interface FlowGrid {
  readonly nx: number;
  readonly ny: number;
  /** Depression-filled elevation [m] (Float64 so the ε gradient survives). */
  readonly filled: Float64Array;
  /** D8 direction code per cell (0..7) or `NO_FLOW` for cells draining off the grid. */
  readonly dir: Int8Array;
  /** Number of cells draining through each cell, itself included. */
  readonly acc: Uint32Array;
  /** Cells in upstream → downstream order (every donor before its receiver). */
  readonly order: Int32Array;
}

/** Minimal binary min-heap over (key, cell) pairs with preallocated typed arrays. */
class CellHeap {
  private readonly keys: Float64Array;
  private readonly cells: Int32Array;
  private size = 0;
  constructor(capacity: number) {
    this.keys = new Float64Array(capacity);
    this.cells = new Int32Array(capacity);
  }
  get length(): number { return this.size; }
  push(key: number, cell: number): void {
    let i = this.size++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      const pk = this.keys[p]!;
      // Ties broken by cell index → fully deterministic order.
      if (pk < key || (pk === key && this.cells[p]! < cell)) break;
      this.keys[i] = pk; this.cells[i] = this.cells[p]!;
      i = p;
    }
    this.keys[i] = key; this.cells[i] = cell;
  }
  pop(): number {
    const top = this.cells[0]!;
    const n = --this.size;
    const key = this.keys[n]!; const cell = this.cells[n]!;
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= n) break;
      const r = c + 1;
      if (r < n && (this.keys[r]! < this.keys[c]! || (this.keys[r] === this.keys[c] && this.cells[r]! < this.cells[c]!))) c = r;
      const ck = this.keys[c]!;
      if (key < ck || (key === ck && cell < this.cells[c]!)) break;
      this.keys[i] = ck; this.cells[i] = this.cells[c]!;
      i = c;
    }
    this.keys[i] = key; this.cells[i] = cell;
    return top;
  }
}

function assertGrid(z: ArrayLike<number>, nx: number, ny: number): void {
  if (!Number.isInteger(nx) || !Number.isInteger(ny) || nx < 2 || ny < 2 || z.length !== nx * ny) {
    throw new RangeError(`Delineation grid must be at least 2×2 with nx·ny values (got ${nx}×${ny}, ${z.length}).`);
  }
}

/** Priority-Flood+ε depression filling; non-finite elevations are treated as very low (open) ground. */
export function fillDepressions(z: ArrayLike<number>, nx: number, ny: number): Float64Array {
  assertGrid(z, nx, ny);
  const n = nx * ny;
  const filled = new Float64Array(n);
  const done = new Uint8Array(n);
  const heap = new CellHeap(n);
  const pit = new Int32Array(n);
  let pitHead = 0; let pitTail = 0;
  const elev = (i: number): number => { const v = z[i]!; return Number.isFinite(v) ? v : -1e9; };
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      if (x !== 0 && y !== 0 && x !== nx - 1 && y !== ny - 1) continue;
      const i = y * nx + x;
      filled[i] = elev(i); done[i] = 1; heap.push(filled[i]!, i);
    }
  }
  while (heap.length > 0 || pitHead < pitTail) {
    const c = pitHead < pitTail ? pit[pitHead++]! : heap.pop();
    const cx = c % nx; const cy = (c - cx) / nx;
    const fc = filled[c]!;
    for (let k = 0; k < 8; k++) {
      const x = cx + D8_DX[k]!; const y = cy + D8_DY[k]!;
      if (x < 0 || y < 0 || x >= nx || y >= ny) continue;
      const i = y * nx + x;
      if (done[i] === 1) continue;
      done[i] = 1;
      const zi = elev(i);
      if (zi <= fc + FILL_EPSILON_M) { filled[i] = fc + FILL_EPSILON_M; pit[pitTail++] = i; }
      else { filled[i] = zi; heap.push(zi, i); }
    }
    if (pitHead === pitTail) { pitHead = 0; pitTail = 0; }
  }
  return filled;
}

/** Steepest-descent D8 directions on a filled surface; border cells without a lower neighbour drain off the grid. */
export function d8FlowDirections(filled: Float64Array, nx: number, ny: number): Int8Array {
  assertGrid(filled, nx, ny);
  const dir = new Int8Array(nx * ny).fill(NO_FLOW);
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const i = y * nx + x;
      const fc = filled[i]!;
      let best = 0; let bestK = NO_FLOW;
      for (let k = 0; k < 8; k++) {
        const xx = x + D8_DX[k]!; const yy = y + D8_DY[k]!;
        if (xx < 0 || yy < 0 || xx >= nx || yy >= ny) continue;
        const drop = (fc - filled[yy * nx + xx]!) / D8_DIST[k]!;
        if (drop > best) { best = drop; bestK = k; }
      }
      dir[i] = bestK;
    }
  }
  return dir;
}

/** Index of the D8 receiver of cell i, or -1 when it drains off the grid. */
export function receiverOf(dir: Int8Array, nx: number, i: number): number {
  const k = dir[i]!;
  if (k === NO_FLOW) return -1;
  const x = (i % nx) + D8_DX[k]!;
  const y = Math.floor(i / nx) + D8_DY[k]!;
  return y * nx + x;
}

/** Upstream cell counts (self included) and the upstream → downstream processing order. */
export function flowAccumulation(dir: Int8Array, nx: number, ny: number): { acc: Uint32Array; order: Int32Array } {
  const n = nx * ny;
  const indeg = new Uint8Array(n);
  for (let i = 0; i < n; i++) { const r = receiverOf(dir, nx, i); if (r >= 0) indeg[r]!++; }
  const order = new Int32Array(n);
  let head = 0; let tail = 0;
  for (let i = 0; i < n; i++) if (indeg[i] === 0) order[tail++] = i;
  const acc = new Uint32Array(n).fill(1);
  while (head < tail) {
    const c = order[head++]!;
    const r = receiverOf(dir, nx, c);
    if (r < 0) continue;
    acc[r] = acc[r]! + acc[c]!;
    if (--indeg[r]! === 0) order[tail++] = r;
  }
  if (tail !== n) throw new Error('Flow directions contain a cycle (filled surface not strictly drained).');
  return { acc, order };
}

/** Full delineation pipeline for one elevation grid. */
export function buildFlowGrid(z: ArrayLike<number>, nx: number, ny: number): FlowGrid {
  const filled = fillDepressions(z, nx, ny);
  const dir = d8FlowDirections(filled, nx, ny);
  const { acc, order } = flowAccumulation(dir, nx, ny);
  return { nx, ny, filled, dir, acc, order };
}

/** 1 = cell drains through `outlet` (the outlet itself included). */
export function upstreamMask(grid: FlowGrid, outlet: number): Uint8Array {
  const { nx, ny, dir } = grid;
  const mask = new Uint8Array(nx * ny);
  const queue = new Int32Array(nx * ny);
  let head = 0; let tail = 0;
  mask[outlet] = 1; queue[tail++] = outlet;
  while (head < tail) {
    const c = queue[head++]!;
    const cx = c % nx; const cy = (c - cx) / nx;
    for (let k = 0; k < 8; k++) {
      const x = cx + D8_DX[k]!; const y = cy + D8_DY[k]!;
      if (x < 0 || y < 0 || x >= nx || y >= ny) continue;
      const i = y * nx + x;
      // Neighbour i drains into c if its direction is the opposite of k.
      if (mask[i] === 0 && dir[i] === ((k + 4) & 7)) { mask[i] = 1; queue[tail++] = i; }
    }
  }
  return mask;
}

/**
 * Forgiving outlet pick for a small preview: a click on a drawn stream (`acc >= streamCells`)
 * keeps the precise {@link snapToStream}; a click next to one first jumps to the nearest drawn
 * stream cell within `searchRadius` cells, then refines there. Without any stream nearby it
 * falls back to the plain snap, so the result never moves further than `searchRadius`.
 */
export function snapToDrawnStream(
  grid: FlowGrid, x: number, y: number, streamCells: number, searchRadius: number, refineRadius: number,
): number {
  const { nx, ny, acc } = grid;
  const cx = Math.min(nx - 1, Math.max(0, Math.round(x)));
  const cy = Math.min(ny - 1, Math.max(0, Math.round(y)));
  if (acc[cy * nx + cx]! >= streamCells) return snapToStream(grid, cx, cy, refineRadius);
  let best = -1; let bestD = Infinity;
  for (let yy = Math.max(0, cy - searchRadius); yy <= Math.min(ny - 1, cy + searchRadius); yy++) {
    for (let xx = Math.max(0, cx - searchRadius); xx <= Math.min(nx - 1, cx + searchRadius); xx++) {
      const d = (xx - cx) ** 2 + (yy - cy) ** 2;
      if (d > searchRadius * searchRadius || d >= bestD || acc[yy * nx + xx]! < streamCells) continue;
      best = yy * nx + xx; bestD = d;
    }
  }
  if (best < 0) return snapToStream(grid, cx, cy, refineRadius);
  return snapToStream(grid, best % nx, Math.floor(best / nx), Math.min(refineRadius, 2));
}

/** Snaps a clicked cell to the cell with the largest upstream area within `radius` cells (the stream). */
export function snapToStream(grid: FlowGrid, x: number, y: number, radius: number): number {
  const { nx, ny, acc } = grid;
  const cx = Math.min(nx - 1, Math.max(0, Math.round(x)));
  const cy = Math.min(ny - 1, Math.max(0, Math.round(y)));
  let best = cy * nx + cx; let bestAcc = acc[best]!; let bestD = 0;
  for (let yy = Math.max(0, cy - radius); yy <= Math.min(ny - 1, cy + radius); yy++) {
    for (let xx = Math.max(0, cx - radius); xx <= Math.min(nx - 1, cx + radius); xx++) {
      const d = (xx - cx) ** 2 + (yy - cy) ** 2;
      if (d > radius * radius) continue;
      const a = acc[yy * nx + xx]!;
      if (a > bestAcc || (a === bestAcc && d < bestD)) { best = yy * nx + xx; bestAcc = a; bestD = d; }
    }
  }
  return best;
}
