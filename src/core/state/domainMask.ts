import { TILE_SIZE, barrierXIndex, barrierYIndex, type SimStateArena } from './arena';
import { DOMAIN_INSIDE, DOMAIN_OUTSIDE, type DomainEdgeMode, type DomainMaskState } from './domainTypes';

/**
 * Map domain mask (Session 25.1): free map shapes on the rectangular grid.
 *
 * Cells with mask 0 lie outside the map: they hold no water (surface, canopy, snow, soil), receive no rain,
 * and are skipped by tile activation. The mask edge is either
 *  - `'wall'`: every face between an inside and an outside cell gets an infinitely high sub-grid barrier
 *    (reflective wall through the unchanged Audusse/HLL kernels → TypeScript and WebAssembly stay bit-identical), or
 *  - `'outfall'`: outside cells touching the map ("ring" cells) act as free-outfall sinks — whatever flows
 *    into them during an SWE step is removed after the step and booked as outflow (like the `free_outfall`
 *    rectangle boundary, but along the drawn outline). Soil water never crosses the outline (Ks = 0 outside).
 *
 * A `'wall'` edge may list `outletCells` (Session 25.2, real catchments): ring cells whose faces to the map stay open
 * and which drain exactly like `'outfall'` ring cells — the divide is a wall, the outlet a free outfall.
 *
 * An all-inside mask installs nothing (`state = null`), so the physics stays bit-identical to an unmasked map.
 */
export type { DomainEdgeMode, DomainMaskState, DomainSlot } from './domainTypes';
export { DOMAIN_INSIDE, DOMAIN_OUTSIDE, createDomainSlot } from './domainTypes';

/** Crest of the reflective mask-edge wall (above any water level). */
export const DOMAIN_WALL_CREST = Number.POSITIVE_INFINITY;
const TILE_OFF = 0; // == TILE_INACTIVE (tileMask imports this module, so no import back)

/** Number of cells that belong to the map (all cells without a mask). */
export function countDomainCells(arena: SimStateArena): number {
  return arena.domain.state?.insideCount ?? arena.cellCount;
}

/** True if the cell lies outside the map shape. */
export function isOutsideDomain(arena: SimStateArena, cellIdx: number): boolean {
  const st = arena.domain.state;
  return st !== null && st.mask[cellIdx] === DOMAIN_OUTSIDE;
}

function hasInsideNeighbour(mask: Uint8Array, nx: number, ny: number, x: number, y: number): boolean {
  const i = y * nx + x;
  return (x > 0 && mask[i - 1] === DOMAIN_INSIDE) || (x < nx - 1 && mask[i + 1] === DOMAIN_INSIDE) ||
    (y > 0 && mask[i - nx] === DOMAIN_INSIDE) || (y < ny - 1 && mask[i + nx] === DOMAIN_INSIDE);
}

/** Validates a raw mask (length, values 0/1) and returns its inside-cell count. */
export function countMaskInside(mask: Uint8Array, cellCount: number): number {
  if (mask.length !== cellCount) {
    throw new RangeError(`Domain mask length ${mask.length} must equal cellCount ${cellCount}.`);
  }
  let inside = 0;
  for (let i = 0; i < cellCount; i++) {
    const v = mask[i]!;
    if (v === DOMAIN_INSIDE) inside++;
    else if (v !== DOMAIN_OUTSIDE) throw new RangeError(`Domain mask value at cell ${i} must be 0 or 1, got ${v}.`);
  }
  if (inside === 0) throw new RangeError('Domain mask must contain at least one inside cell.');
  return inside;
}

/**
 * Checks catchment outlet cells: `'wall'` edge only, integer indices of outside cells that touch the map
 * (ring cells), no duplicates. Returns them sorted.
 */
export function validateOutletCells(
  mask: Uint8Array, nx: number, ny: number, edge: DomainEdgeMode, cells: readonly number[],
): Int32Array {
  if (cells.length === 0) return new Int32Array(0);
  if (edge !== 'wall') throw new RangeError('Domain outlet cells are only allowed with a "wall" edge.');
  for (const c of cells) {
    if (!Number.isInteger(c) || c < 0 || c >= nx * ny) throw new RangeError(`Domain outlet cell ${c} is outside the grid.`);
  }
  const sorted = Int32Array.from(cells).sort();
  for (let n = 0; n < sorted.length; n++) {
    const i = sorted[n]!;
    if (n > 0 && sorted[n - 1] === i) throw new RangeError(`Domain outlet cell ${i} is listed twice.`);
    if (mask[i] !== DOMAIN_OUTSIDE || !hasInsideNeighbour(mask, nx, ny, i % nx, Math.floor(i / nx))) {
      throw new RangeError(`Domain outlet cell ${i} must be an outside cell touching the map.`);
    }
  }
  return sorted;
}

/** Removes all water from an outside cell and seals its soil column (no storage, no lateral/vertical flow). */
function makeCellInert(arena: SimStateArena, i: number): void {
  arena.h[i] = 0; arena.qx[i] = 0; arena.qy[i] = 0;
  arena.canopyStorage[i] = 0; arena.snowSwe[i] = 0; arena.cumInfil[i] = 0;
  const { nLayers } = arena.config;
  for (let k = 0; k < nLayers; k++) {
    const idx = k * arena.cellCount + i;
    arena.layerTheta[idx] = 0;
    arena.layerKs[idx] = 0;
  }
}

/**
 * Installs the map shape on a freshly hydrated arena (after the initial water table, before engines are built).
 * Returns the installed state, or null when the mask covers the whole rectangle (no-op, bit-identical physics).
 */
export function installDomainMask(
  arena: SimStateArena, rawMask: Uint8Array, edge: DomainEdgeMode, outletCells: readonly number[] = [],
): DomainMaskState | null {
  if (edge !== 'wall' && edge !== 'outfall') throw new RangeError(`Unknown domain edge mode "${String(edge)}".`);
  const { nx, ny } = arena.config;
  const { cellCount } = arena;
  const insideCount = countMaskInside(rawMask, cellCount);
  if (insideCount === cellCount) {
    arena.domain.state = null;
    return null;
  }
  const mask = Uint8Array.from(rawMask);
  const outlets = validateOutletCells(mask, nx, ny, edge, outletCells);
  const isOutlet = new Uint8Array(cellCount);
  for (let n = 0; n < outlets.length; n++) isOutlet[outlets[n]!] = 1;
  const tilesX = nx / TILE_SIZE;
  const relevantTiles = new Uint8Array(tilesX * (ny / TILE_SIZE));
  const drain: number[] = [];

  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const i = y * nx + x;
      const inside = mask[i] === DOMAIN_INSIDE;
      const ring = !inside && hasInsideNeighbour(mask, nx, ny, x, y);
      if (inside || ring) relevantTiles[(y >> 4) * tilesX + (x >> 4)] = 1;
      if (!inside) makeCellInert(arena, i);
      if (ring && (edge === 'outfall' || isOutlet[i] === 1)) drain.push(i);
      if (edge !== 'wall') continue;
      if (x > 0 && mask[i - 1] !== mask[i] && isOutlet[i]! + isOutlet[i - 1]! === 0) {
        arena.barrierX[barrierXIndex(nx, x, y)] = DOMAIN_WALL_CREST;
      }
      if (y > 0 && mask[i - nx] !== mask[i] && isOutlet[i]! + isOutlet[i - nx]! === 0) {
        arena.barrierY[barrierYIndex(nx, x, y)] = DOMAIN_WALL_CREST;
      }
    }
  }

  const state: DomainMaskState = Object.freeze({
    mask, edge, insideCount, relevantTiles, drainCells: Int32Array.from(drain), outletCells: outlets,
  });
  arena.domain.state = state;
  return state;
}

/** Clears tiles that hold neither map nor ring cells (they are provably dry); returns the remaining active count. */
export function restrictTilesToDomain(arena: SimStateArena, fallbackCount: number): number {
  const st = arena.domain.state;
  if (st === null) return fallbackCount;
  const { activeTiles } = arena;
  const relevant = st.relevantTiles;
  let count = 0;
  for (let t = 0; t < activeTiles.length; t++) {
    if (activeTiles[t] === TILE_OFF) continue;
    if (relevant[t] === 0) activeTiles[t] = TILE_OFF;
    else count++;
  }
  return count;
}

/**
 * `'outfall'` edge: removes the water that flowed into ring cells during the last SWE step (exact Kahan volume)
 * and returns it [m³] so the caller books it as outflow. No-op for `'wall'` or unmasked arenas.
 */
export function drainDomainOutfall(arena: SimStateArena, hCarry?: Float32Array, hPrev?: Float32Array): number {
  const st = arena.domain.state;
  if (st === null || st.drainCells.length === 0) return 0;
  const { h, qx, qy } = arena;
  const cells = st.drainCells;
  const useCarry = hCarry !== undefined && hPrev !== undefined;
  let drainedDepth = 0;
  for (let n = 0; n < cells.length; n++) {
    const i = cells[n]!;
    const hCur = h[i]!;
    if (hCur <= 0 && qx[i] === 0 && qy[i] === 0) continue;
    drainedDepth += useCarry && hCur === hPrev[i]! ? hCur + hCarry[i]! : hCur;
    h[i] = 0; qx[i] = 0; qy[i] = 0;
    if (useCarry) { hPrev[i] = 0; hCarry[i] = 0; }
  }
  const dx = arena.config.dx;
  return drainedDepth * dx * dx;
}

/** True if a cell face touches an outside cell (its crest is owned by the map shape and must not be edited). */
export function isDomainEdgeFace(arena: SimStateArena, axis: 'x' | 'y', faceX: number, faceY: number): boolean {
  const st = arena.domain.state;
  if (st === null) return false;
  const { nx, ny } = arena.config;
  const m = st.mask;
  if (axis === 'x') {
    const left = faceX > 0 ? m[faceY * nx + faceX - 1] : DOMAIN_INSIDE;
    const right = faceX < nx ? m[faceY * nx + faceX] : DOMAIN_INSIDE;
    return left === DOMAIN_OUTSIDE || right === DOMAIN_OUTSIDE;
  }
  const up = faceY > 0 ? m[(faceY - 1) * nx + faceX] : DOMAIN_INSIDE;
  const down = faceY < ny ? m[faceY * nx + faceX] : DOMAIN_INSIDE;
  return up === DOMAIN_OUTSIDE || down === DOMAIN_OUTSIDE;
}

/** Mean bed elevation of the map cells (same summation order as the unmasked full-grid mean). */
export function meanDomainElevation(arena: SimStateArena): number {
  const st = arena.domain.state;
  const { z, cellCount } = arena;
  let zSum = 0;
  if (st === null) {
    for (let i = 0; i < cellCount; i++) zSum += z[i] ?? 0;
    return zSum / cellCount;
  }
  for (let i = 0; i < cellCount; i++) if (st.mask[i] === DOMAIN_INSIDE) zSum += z[i]!;
  return zSum / st.insideCount;
}
