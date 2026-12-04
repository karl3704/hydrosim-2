import { type BoundarySide } from '../../core/engine/computeBackend';
import { receiverOf, upstreamMask, type FlowGrid } from './catchmentDelineation';
import { upstreamAttributes } from './upstreamDem';

/**
 * Rivers that enter a catchment part through its wall (Session 25.3): when a part is simulated without the parts
 * upstream of it, the water of those parts arrives as an `'inflow'` through the divide wall (`wallCells`).
 */

export interface WallEntry {
  readonly side: BoundarySide;
  /** Map cells whose `side` face is the wall the river crosses (≥ 1, contiguous along the wall). */
  readonly cells: readonly number[];
  /** Outside cell from which the river flows in. */
  readonly outsideCell: number;
  /** Upstream area inside the download but outside the map [km²]. */
  readonly areaKm2: number;
  readonly reliefM: number;
  /** Fine upstream mask of `outsideCell` (to add rivers that enter the download upstream of this wall). */
  readonly upstream: Uint8Array;
}

const WIDEN_CELLS = 2;
const WIDEN_HEAD_M = 1;
const MERGE_RADIUS = 3;

function sideTowards(n: number, o: number, nx: number): BoundarySide {
  if (o === n - 1) return 'W';
  if (o === n + 1) return 'E';
  return o === n - nx ? 'N' : 'S';
}

function across(side: BoundarySide, c: number, nx: number): number {
  if (side === 'W') return c % nx === 0 ? -1 : c - 1;
  if (side === 'E') return c % nx === nx - 1 ? -1 : c + 1;
  return side === 'N' ? c - nx : c + nx;
}

/** Map cell next to `o` whose face towards `o` is the wall (prefers the D8 receiver, else the lowest). */
function entryCell(grid: FlowGrid, mask: Uint8Array, o: number, r: number): number {
  const { nx, ny, filled } = grid;
  const x = o % nx; const y = Math.floor(o / nx);
  const cand = [x > 0 ? o - 1 : -1, x < nx - 1 ? o + 1 : -1, y > 0 ? o - nx : -1, y < ny - 1 ? o + nx : -1]
    .filter((n) => n >= 0 && mask[n] === 1);
  if (cand.includes(r)) return r;
  let best = -1;
  for (const n of cand) if (best < 0 || filled[n]! < filled[best]!) best = n;
  return best;
}

/** All river entries through the map wall with an outside upstream area ≥ `minAreaKm2`, largest first. */
export function findWallEntries(grid: FlowGrid, mask: Uint8Array, cellAreaKm2: number, minAreaKm2: number, maxCount = 8): WallEntry[] {
  const { nx, ny, dir, order, filled } = grid;
  const accOut = new Float64Array(nx * ny);
  const found: { o: number; r: number; acc: number }[] = [];
  for (let k = 0; k < order.length; k++) {
    const i = order[k]!;
    if (mask[i] === 1) continue;
    accOut[i]! += 1;
    const r = receiverOf(dir, nx, i);
    if (r < 0) continue;
    if (mask[r] === 1) found.push({ o: i, r, acc: accOut[i]! });
    else accOut[r]! += accOut[i]!;
  }
  found.sort((a, b) => b.acc - a.acc || a.o - b.o);
  const { maxUpstreamZ } = upstreamAttributes(grid);
  const out: WallEntry[] = [];
  for (const f of found) {
    if (f.acc * cellAreaKm2 < minAreaKm2 || out.length >= maxCount) break;
    const ox = f.o % nx; const oy = Math.floor(f.o / nx);
    if (out.some((e) => Math.max(Math.abs((e.outsideCell % nx) - ox), Math.abs(Math.floor(e.outsideCell / nx) - oy)) <= MERGE_RADIUS)) continue;
    const n0 = entryCell(grid, mask, f.o, f.r);
    if (n0 < 0) continue;
    const side = sideTowards(n0, f.o, nx);
    const step = side === 'W' || side === 'E' ? nx : 1; // walk along the wall
    const cells = [n0];
    for (const sgn of [-1, 1]) {
      for (let k = 1; k <= WIDEN_CELLS; k++) {
        const c = n0 + sgn * k * step;
        if (c < 0 || c >= nx * ny || (step === 1 && Math.floor(c / nx) !== Math.floor(n0 / nx))) break;
        const a = across(side, c, nx);
        if (mask[c] !== 1 || a < 0 || a >= nx * ny || mask[a] !== 0 || filled[c]! > filled[n0]! + WIDEN_HEAD_M) break;
        cells.push(c);
      }
    }
    out.push({
      side, cells: cells.sort((a, b) => a - b), outsideCell: f.o, areaKm2: f.acc * cellAreaKm2,
      reliefM: Math.max(0, maxUpstreamZ[f.o]! - filled[f.o]!), upstream: upstreamMask(grid, f.o),
    });
  }
  return out;
}
