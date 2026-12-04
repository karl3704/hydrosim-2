import { type BoundarySide, type BoundarySpec } from '../engine/computeBackend';
import { type GridConfig, type SimStateArena } from '../state/arena';
import { TILE_INACTIVE, markCellActive } from '../state/tileMask';
import { GRAVITY, H_EPS } from '../swe/hllFlux';

/**
 * Inflow through a map-shape wall (Session 25.3, "inflow for cut rivers").
 *
 * The existing `'inflow'` boundary type normally sits on a rectangle edge. When a catchment part is simulated
 * without its upstream parts, the river enters the map through the closed divide wall instead. A `BoundarySpec`
 * with `wallCells` keeps the same type and the same face-flux formula as the rectangle edge: the prescribed
 * discharge Q(t) enters the listed inside cells through their `side` face (which must be a wall to an outside
 * cell), distributed over the wet cells (or the lowest cells while dry), and is booked as boundary inflow.
 * The face itself stays a wall for the SWE kernels, so the TypeScript and WebAssembly backends stay bit-identical.
 */

/** Most cells one wall inflow may list (a river mouth across a wall is a few cells wide). */
export const MAX_WALL_INFLOW_CELLS = 64;
const THALWEG_TOL_M = 0.05;

export interface CompiledWallInflow {
  readonly specIdx: number;
  readonly side: BoundarySide;
  readonly cells: Int32Array;
  /** Per-cell unit discharge [m²/s] of the last distribution (scratch). */
  readonly q: Float64Array;
}

function neighbourAcross(side: BoundarySide, nx: number, ny: number, cell: number): number {
  const x = cell % nx; const y = (cell - x) / nx;
  if (side === 'W') return x > 0 ? cell - 1 : -1;
  if (side === 'E') return x < nx - 1 ? cell + 1 : -1;
  if (side === 'N') return y > 0 ? cell - nx : -1;
  return y < ny - 1 ? cell + nx : -1;
}

/** Validates one wall-inflow spec against the map shape and returns its compiled form. */
export function compileWallInflow(
  config: GridConfig, spec: BoundarySpec, specIdx: number, cellMask: Uint8Array | null | undefined,
): CompiledWallInflow {
  const cells = spec.wallCells ?? [];
  const { nx, ny } = config;
  if (spec.type !== 'inflow') throw new RangeError(`Boundary spec[${specIdx}]: wallCells are only allowed for "inflow".`);
  if (!cellMask) throw new RangeError(`Boundary spec[${specIdx}]: a wall inflow needs a map shape (domain mask).`);
  if (cells.length === 0 || cells.length > MAX_WALL_INFLOW_CELLS) {
    throw new RangeError(`Boundary spec[${specIdx}]: wallCells must list 1..${MAX_WALL_INFLOW_CELLS} cells.`);
  }
  const sorted = Int32Array.from(cells).sort();
  for (let n = 0; n < sorted.length; n++) {
    const c = sorted[n]!;
    if (!Number.isInteger(cells[n]) || c < 0 || c >= nx * ny) throw new RangeError(`Wall inflow cell ${String(cells[n])} is outside the grid.`);
    if (n > 0 && sorted[n - 1] === c) throw new RangeError(`Wall inflow cell ${c} is listed twice.`);
    const nb = neighbourAcross(spec.side, nx, ny, c);
    if (cellMask[c] !== 1 || nb < 0 || cellMask[nb] !== 0) {
      throw new RangeError(`Wall inflow cell ${c} must be a map cell whose ${spec.side} face is the map wall.`);
    }
  }
  return { specIdx, side: spec.side, cells: sorted, q: new Float64Array(sorted.length) };
}

/** Splits Q [m³/s] over the cells like the rectangle-edge inflow: by depth when wet, else over the lowest cells. */
export function distributeWallInflow(arena: SimStateArena, w: CompiledWallInflow, qTotal: number): void {
  const { h, z } = arena;
  const { cells, q } = w;
  q.fill(0);
  if (!(qTotal > 0)) return;
  let wetSum = 0; let zMin = Number.POSITIVE_INFINITY;
  for (let n = 0; n < cells.length; n++) {
    const c = cells[n]!;
    if (h[c]! > H_EPS) wetSum += h[c]!;
    if (z[c]! < zMin) zMin = z[c]!;
  }
  let denom = wetSum;
  if (wetSum <= 0) for (let n = 0; n < cells.length; n++) if (z[cells[n]!]! <= zMin + THALWEG_TOL_M) denom += 1;
  if (denom <= 0) return;
  const scale = qTotal / (arena.config.dx * denom);
  for (let n = 0; n < cells.length; n++) {
    const c = cells[n]!;
    if (wetSum > 0) { if (h[c]! > H_EPS) q[n] = h[c]! * scale; }
    else if (z[c]! <= zMin + THALWEG_TOL_M) q[n] = scale;
  }
}

/** Marks the tiles of an active wall inflow (cardinal halo) so the SWE step visits them. */
export function activateWallInflowTiles(arena: SimStateArena, w: CompiledWallInflow): void {
  const nx = arena.config.nx;
  for (let n = 0; n < w.cells.length; n++) {
    const c = w.cells[n]!;
    markCellActive(arena, c % nx, Math.floor(c / nx), 'cardinal');
  }
}

/** Largest wave speed the injected discharge imposes (critical depth), for the CFL step. */
export function wallInflowWaveSpeed(arena: SimStateArena, w: CompiledWallInflow): number {
  let s = 0;
  for (let n = 0; n < w.cells.length; n++) {
    const qIn = w.q[n]!;
    if (qIn <= 0) continue;
    const hBc = Math.max(arena.h[w.cells[n]!]!, Math.cbrt((qIn * qIn) / GRAVITY));
    s = Math.max(s, qIn / hBc + Math.sqrt(GRAVITY * hBc));
  }
  return s;
}

/**
 * Adds the distributed inflow to the face-flux accumulators (mass + advective momentum into the map; the wall
 * pressure is already part of the interior kernel) and returns the injected volume [m³]. Cells in tiles that the
 * step does not visit receive nothing and nothing is booked.
 */
export function applyWallInflowFluxes(arena: SimStateArena, w: CompiledWallInflow, dt: number): number {
  const { nx, dx } = arena.config;
  const tilesX = nx >> 4;
  const { h, activeTiles, scratchFluxH } = arena;
  const isX = w.side === 'W' || w.side === 'E';
  const sign = w.side === 'W' || w.side === 'N' ? 1 : -1; // water moves away from the wall face
  const scratchQn = isX ? arena.scratchFluxQx : arena.scratchFluxQy;
  let volume = 0;
  for (let n = 0; n < w.cells.length; n++) {
    const qIn = w.q[n]!;
    if (qIn <= 0) continue;
    const c = w.cells[n]!;
    const x = c % nx; const y = (c - x) / nx;
    if ((activeTiles[(y >> 4) * tilesX + (x >> 4)] ?? 0) === TILE_INACTIVE) continue;
    const hBc = Math.max(h[c]!, Math.cbrt((qIn * qIn) / GRAVITY));
    scratchFluxH[c] = scratchFluxH[c]! + qIn;
    scratchQn[c] = scratchQn[c]! + Math.fround(sign * qIn * (qIn / hBc));
    volume += qIn * dx * dt;
  }
  return volume;
}
