import { TILE_CORE_MARKER, TILE_INACTIVE } from '../../state/tileMask';
import { TILE_SIZE, type ArenaFieldAllocator, type GridConfig, type SimStateArena } from '../../state/arena';

/**
 * Fixed layout of the WebAssembly linear memory behind one loaded grid.
 * Header (byte offsets): [0] f64 CFL result · [8..32) f64 rain sums · [64..192) f64 canopy `k_int` table ·
 * then the bump-allocated arena fields. Memory never grows, so JavaScript views are never detached.
 */

export const PAGE_BYTES = 65_536;
export const ALIGN = 16;
/** f64 result slot of the CFL scan (max |u|^2). */
export const RESULT_PTR = 0;
/** Three f64 rain sums (total, intercepted, throughfall) written by the rain kernel. */
export const RAIN_SUMS_PTR = 8;
/** `VEG_CANOPY_K_INT_M` copied as f64 (up to 16 vegetation ids). */
export const VEG_TABLE_PTR = 64;
export const VEG_TABLE_MAX = 16;
export const HEADER_BYTES = 256;

/**
 * Which arena fields the memory holds: SWE only, + rain/canopy/snow fields (Session 27), + soil layers, moisture
 * carries and the lateral-flow workspace (Session 27.1). Each tier contains the previous one.
 */
export type WasmMemoryTier = 'swe' | 'swe+canopy' | 'swe+canopy+soil';

/** Bytes of the soil kernels' own regions: two 256-entry f64 material tables and the result slots. */
export const SOIL_KERNEL_REGION_BYTES = 2 * 256 * 8 + 8 * 8 + 2 * ALIGN;

/** Bytes an arena (+ one engine's carry pairs) needs for `config` at `tier`. */
export function estimateWasmSweBytes(config: GridConfig, tier: WasmMemoryTier = 'swe'): number {
  const cells = config.nx * config.ny;
  const layerCells = config.nLayers * cells;
  const tiles = (config.nx / TILE_SIZE) * (config.ny / TILE_SIZE);
  const f32Arrays = 10 * cells + (config.nx + 1) * config.ny + config.nx * (config.ny + 1);
  // lai, canopyStorage, canopyPrev, canopyCarry, snowSwe, snowPrev, snowCarry (f32) + vegType, mask copy (u8).
  const canopy = tier !== 'swe' ? 7 * cells * 4 + 2 * cells + 9 * ALIGN : 0;
  // dz, porosity, Ks, theta, thetaPrev, thetaCarry (f32) + material id (u8) per layer cell; workspace 6 f64 + 3 u8 per cell.
  const soil = tier === 'swe+canopy+soil'
    ? layerCells * (6 * 4 + 1) + cells * (6 * 8 + 3) + 16 * ALIGN + SOIL_KERNEL_REGION_BYTES
    : 0;
  return HEADER_BYTES + f32Arrays * 4 + tiles + 16 * ALIGN + canopy + soil;
}

export class BumpAllocator implements ArenaFieldAllocator {
  private next = HEADER_BYTES;
  readonly placesCanopyFields: boolean;
  readonly placesSoilFields: boolean;
  constructor(private readonly buffer: ArrayBuffer, tier: WasmMemoryTier) {
    this.placesCanopyFields = tier !== 'swe';
    this.placesSoilFields = tier === 'swe+canopy+soil';
  }
  /** Byte offset of a fresh zeroed block (used for the runtime's own reserved regions). */
  take(bytes: number): number {
    const at = Math.ceil(this.next / ALIGN) * ALIGN;
    if (at + bytes > this.buffer.byteLength) throw new RangeError('WASM SWE memory exhausted');
    this.next = at + bytes;
    return at;
  }
  float32(length: number): Float32Array { return new Float32Array(this.buffer, this.take(length * 4), length); }
  uint8(length: number): Uint8Array { return new Uint8Array(this.buffer, this.take(length), length); }
  float64(length: number): Float64Array { return new Float64Array(this.buffer, this.take(length * 8), length); }
}

/** TypeScript fallback for foreign arenas: same marking as rebuildActiveTiles' built-in scan. */
export function scanWetTilesJs(arena: SimStateArena, wetEps: number): void {
  const { nx, ny } = arena.config;
  const { h, qx, qy, activeTiles } = arena;
  const tilesX = nx >> 4;
  for (let ty = 0; ty < ny >> 4; ty++) {
    for (let tx = 0; tx < tilesX; tx++) {
      let wet = false;
      for (let ly = 0; ly < TILE_SIZE && !wet; ly++) {
        const row = ((ty << 4) + ly) * nx + (tx << 4);
        for (let lx = 0; lx < TILE_SIZE; lx++) {
          const i = row + lx;
          if (h[i]! > wetEps || qx[i]! !== 0 || qy[i]! !== 0) { wet = true; break; }
        }
      }
      activeTiles[ty * tilesX + tx] = wet ? TILE_CORE_MARKER : TILE_INACTIVE;
    }
  }
}
