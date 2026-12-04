import { TILE_SIZE, type GridConfig, type SimStateArena } from './arena';
import { restrictTilesToDomain } from './domainMask';

export const TILE_INACTIVE = 0;
export const TILE_ACTIVE = 1;
/** Intermediate marker for wet core tiles before halo dilation (wet-tile scanners must write exactly this). */
export const TILE_CORE_MARKER = 2;

export const DEFAULT_WET_EPS = 1e-6;

export type TileHaloMode = 'none' | 'cardinal' | 'moore';

export interface TileGridDims {
  readonly tilesX: number;
  readonly tilesY: number;
  readonly tileCount: number;
  readonly tileSize: 16;
}

export interface RebuildActiveTilesOptions {
  readonly wetEps?: number;
  readonly halo?: TileHaloMode;
  readonly forceAllActive?: boolean;
  readonly wetScanner?: WetTileScanner; // optional accelerated scan with identical logic
}
/** Marks every tile with any `h > wetEps`, `qx !== 0` or `qy !== 0` cell as TILE_CORE_MARKER, others TILE_INACTIVE. */
export type WetTileScanner = (arena: SimStateArena, wetEps: number) => void;

export function getTileGridDims(config: GridConfig): TileGridDims {
  const tilesX = config.nx / TILE_SIZE;
  const tilesY = config.ny / TILE_SIZE;
  return {
    tilesX,
    tilesY,
    tileCount: tilesX * tilesY,
    tileSize: TILE_SIZE,
  };
}

export function tileIndex(tilesX: number, tx: number, ty: number): number {
  return ty * tilesX + tx;
}

export function cellToTileCoords(x: number, y: number): readonly [number, number] {
  return [x >> 4, y >> 4];
}

export function cellToTileIndex(nx: number, x: number, y: number): number {
  const tilesX = nx >> 4;
  return (y >> 4) * tilesX + (x >> 4);
}

export function clearActiveTiles(activeTiles: Uint8Array): void {
  activeTiles.fill(TILE_INACTIVE);
}

export function activateAllTiles(activeTiles: Uint8Array): number {
  activeTiles.fill(TILE_ACTIVE);
  return activeTiles.length;
}

export function countActiveTiles(activeTiles: Uint8Array): number {
  let count = 0;
  for (let i = 0; i < activeTiles.length; i++) {
    if ((activeTiles[i] ?? 0) !== TILE_INACTIVE) {
      count++;
    }
  }
  return count;
}

export function getActiveTileFraction(activeTiles: Uint8Array): number {
  if (activeTiles.length === 0) return 0;
  return countActiveTiles(activeTiles) / activeTiles.length;
}

function activateNeighborIfInactive(
  activeTiles: Uint8Array,
  tilesX: number,
  tilesY: number,
  tx: number,
  ty: number,
): number {
  if (tx < 0 || tx >= tilesX || ty < 0 || ty >= tilesY) {
    return 0;
  }
  const idx = ty * tilesX + tx;
  if ((activeTiles[idx] ?? 0) === TILE_INACTIVE) {
    activeTiles[idx] = TILE_ACTIVE;
    return 1;
  }
  return 0;
}

export function markTileActive(
  activeTiles: Uint8Array,
  tilesX: number,
  tilesY: number,
  tx: number,
  ty: number,
  halo: TileHaloMode = 'cardinal',
): void {
  if (tx < 0 || tx >= tilesX || ty < 0 || ty >= tilesY) {
    return;
  }
  activeTiles[ty * tilesX + tx] = TILE_ACTIVE;
  if (halo === 'none') return;

  activateNeighborIfInactive(activeTiles, tilesX, tilesY, tx - 1, ty);
  activateNeighborIfInactive(activeTiles, tilesX, tilesY, tx + 1, ty);
  activateNeighborIfInactive(activeTiles, tilesX, tilesY, tx, ty - 1);
  activateNeighborIfInactive(activeTiles, tilesX, tilesY, tx, ty + 1);

  if (halo === 'moore') {
    activateNeighborIfInactive(activeTiles, tilesX, tilesY, tx - 1, ty - 1);
    activateNeighborIfInactive(activeTiles, tilesX, tilesY, tx + 1, ty - 1);
    activateNeighborIfInactive(activeTiles, tilesX, tilesY, tx - 1, ty + 1);
    activateNeighborIfInactive(activeTiles, tilesX, tilesY, tx + 1, ty + 1);
  }
}

export function markCellActive(
  arena: SimStateArena,
  x: number,
  y: number,
  halo: TileHaloMode = 'cardinal',
): void {
  const { nx, ny } = arena.config;
  if (x < 0 || x >= nx || y < 0 || y >= ny) {
    return;
  }
  markTileActive(arena.activeTiles, nx >> 4, ny >> 4, x >> 4, y >> 4, halo);
}

/** Marks all tiles overlapping the inclusive cell rectangle [x0..x1] x [y0..y1] active. */
export function markRectActive(
  arena: SimStateArena,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  halo: TileHaloMode = 'cardinal',
): void {
  const { nx, ny } = arena.config;
  const cx0 = Math.max(0, Math.min(nx - 1, Math.min(x0, x1)));
  const cx1 = Math.max(0, Math.min(nx - 1, Math.max(x0, x1)));
  const cy0 = Math.max(0, Math.min(ny - 1, Math.min(y0, y1)));
  const cy1 = Math.max(0, Math.min(ny - 1, Math.max(y0, y1)));

  const tilesX = nx >> 4;
  const tilesY = ny >> 4;
  const tx0 = cx0 >> 4;
  const tx1 = cx1 >> 4;
  const ty0 = cy0 >> 4;
  const ty1 = cy1 >> 4;

  for (let ty = ty0; ty <= ty1; ty++) {
    for (let tx = tx0; tx <= tx1; tx++) {
      markTileActive(arena.activeTiles, tilesX, tilesY, tx, ty, halo);
    }
  }
}

function isTileWet(h: Float32Array, qx: Float32Array, qy: Float32Array, nx: number, tx: number, ty: number, wetEps: number): boolean {
  const xStart = tx << 4;
  const yStart = ty << 4;
  for (let ly = 0; ly < TILE_SIZE; ly++) {
    const rowOffset = (yStart + ly) * nx + xStart;
    for (let lx = 0; lx < TILE_SIZE; lx++) {
      const idx = rowOffset + lx;
      if (
        (h[idx] ?? 0) > wetEps ||
        (qx[idx] ?? 0) !== 0 ||
        (qy[idx] ?? 0) !== 0
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Rebuilds the 16x16 active-tile mask in-place with zero allocations.
 * Uses a two-pass marker (TILE_CORE_MARKER -> TILE_ACTIVE + halo) so dilation never cascades.
 * Returns the total number of active tiles.
 */
export function rebuildActiveTiles(
  arena: SimStateArena,
  options: RebuildActiveTilesOptions = {},
): number {
  const { activeTiles, h, qx, qy, config } = arena;
  if (options.forceAllActive) {
    return activateAllTiles(activeTiles);
  }

  const wetEps = options.wetEps ?? DEFAULT_WET_EPS;
  const halo = options.halo ?? 'cardinal';
  const tilesX = config.nx >> 4;
  const tilesY = config.ny >> 4;

  activeTiles.fill(TILE_INACTIVE);

  if (options.wetScanner) {
    options.wetScanner(arena, wetEps);
  } else {
    for (let ty = 0; ty < tilesY; ty++) {
      for (let tx = 0; tx < tilesX; tx++) {
        if (isTileWet(h, qx, qy, config.nx, tx, ty, wetEps)) {
          activeTiles[ty * tilesX + tx] = TILE_CORE_MARKER;
        }
      }
    }
  }

  let activeCount = 0;
  for (let ty = 0; ty < tilesY; ty++) {
    for (let tx = 0; tx < tilesX; tx++) {
      const idx = ty * tilesX + tx;
      if ((activeTiles[idx] ?? 0) !== TILE_CORE_MARKER) {
        continue;
      }
      activeTiles[idx] = TILE_ACTIVE;
      activeCount++;

      if (halo === 'none') continue;
      activeCount += activateNeighborIfInactive(activeTiles, tilesX, tilesY, tx - 1, ty);
      activeCount += activateNeighborIfInactive(activeTiles, tilesX, tilesY, tx + 1, ty);
      activeCount += activateNeighborIfInactive(activeTiles, tilesX, tilesY, tx, ty - 1);
      activeCount += activateNeighborIfInactive(activeTiles, tilesX, tilesY, tx, ty + 1);

      if (halo === 'moore') {
        activeCount += activateNeighborIfInactive(activeTiles, tilesX, tilesY, tx - 1, ty - 1);
        activeCount += activateNeighborIfInactive(activeTiles, tilesX, tilesY, tx + 1, ty - 1);
        activeCount += activateNeighborIfInactive(activeTiles, tilesX, tilesY, tx - 1, ty + 1);
        activeCount += activateNeighborIfInactive(activeTiles, tilesX, tilesY, tx + 1, ty + 1);
      }
    }
  }
  // Map shape (Session 25.1): tiles without map/ring cells are provably dry → never visited.
  return restrictTilesToDomain(arena, activeCount);
}
