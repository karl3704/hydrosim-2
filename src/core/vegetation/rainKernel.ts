import { type SimStateArena } from '../state/arena';
import { markTileActive } from '../state/tileMask';
import { VEGETATION_SPECS } from '../state/vegetationSpecs';

/**
 * Rain + canopy interception hot loop (Session 27): the TypeScript reference of the engine's Kahan-carry path
 * and the contract an accelerated port (the WebAssembly kernel in `engine/wasm/rainKernelWasm.ts`) must meet
 * bit for bit. Inputs: arena fields `lai`, `vegType`, `canopyStorage`, `h`, the domain mask and the carry
 * pairs; outputs: updated canopy/depth (+ carries) and the Float64 depth sums, accumulated in cell order.
 */

/** Interception capacity per unit LAI used when a vegetation spec has none [m]. */
export const DEFAULT_FALLBACK_K_INT_M = 0.00045;

/** `k_int` per vegetation id (fallback applied), shared by the TypeScript loop and the WebAssembly table. */
export const VEG_CANOPY_K_INT_M = Float64Array.from(
  VEGETATION_SPECS,
  (s) => (s.kIntPerLaiM > 0 ? s.kIntPerLaiM : DEFAULT_FALLBACK_K_INT_M),
);

/**
 * A zeroed Float32 view for canopy/snow carries: in the backend's memory when it placed the canopy fields there
 * (so its kernels can read them), else — or if that memory is full — on the heap (TypeScript loops then run).
 */
export function canopyFieldF32(arena: SimStateArena, length: number): Float32Array {
  const alloc = arena.sweAllocator?.placesCanopyFields === true ? arena.sweAllocator : null;
  if (alloc) try { return alloc.float32(length); } catch { /* memory full → heap */ }
  return new Float32Array(length);
}

export interface RainKernelSums {
  totalRainDepth: number;
  interceptedDepth: number;
  throughfallDepth: number;
  wettedCellCount: number;
}

/**
 * Accelerated carry-path rain/interception. Must reproduce `rainInterceptionCarryJs` exactly (every stored bit
 * and every sum); returns false — touching nothing — when it cannot run on these arrays (caller uses the TS loop).
 */
export type RainInterceptionKernel = (
  arena: SimStateArena, rainDepthM: number,
  canopyPrev: Float32Array, canopyCarry: Float32Array, hPrev: Float32Array, hCarry: Float32Array,
  out: RainKernelSums,
) => boolean;

/** TypeScript reference: canopy fills first (`S_max = k_int · LAI`), the rest is throughfall onto `h`. */
export function rainInterceptionCarryJs(
  arena: SimStateArena, rainDepthM: number,
  sPrev: Float32Array, sBuf: Float32Array, hPrev: Float32Array, hBuf: Float32Array,
  out: RainKernelSums,
): void {
  const { cellCount, vegType, lai, canopyStorage, h } = arena;
  const vegLen = VEG_CANOPY_K_INT_M.length;
  const dm = arena.domain.state?.mask ?? null; // map shape: no rain outside (Session 25.1)
  let totalRainDepth = 0; let interceptedDepth = 0; let throughfallDepth = 0; let wettedCellCount = 0;
  for (let i = 0; i < cellCount; i++) {
    if (dm !== null && dm[i] === 0) continue;
    const laiVal = lai[i]!;
    let intercepted = 0;
    let throughfall = rainDepthM;
    if (laiVal > 0) {
      const vt = vegType[i]!;
      const sMax = VEG_CANOPY_K_INT_M[vt < vegLen ? vt : 0]! * laiVal;
      const sCur = canopyStorage[i]!;
      const sExact = sCur === sPrev[i]! ? sCur + sBuf[i]! : sCur;
      const space = sMax > sExact ? sMax - sExact : 0;
      intercepted = rainDepthM <= space ? rainDepthM : space;
      throughfall = rainDepthM - intercepted;
      if (intercepted > 0) {
        const ex = sExact + intercepted;
        const nxt = Math.fround(ex);
        canopyStorage[i] = nxt; sPrev[i] = nxt; sBuf[i] = ex - nxt;
      }
    }
    if (throughfall > 0) {
      const hCur = h[i]!;
      const hEx = (hCur === hPrev[i]! ? hCur + hBuf[i]! : hCur) + throughfall;
      const hNxt = Math.fround(hEx);
      h[i] = hNxt; hPrev[i] = hNxt; hBuf[i] = hEx - hNxt;
      wettedCellCount++;
    }
    interceptedDepth += intercepted; throughfallDepth += throughfall; totalRainDepth += rainDepthM;
  }
  out.totalRainDepth = totalRainDepth; out.interceptedDepth = interceptedDepth;
  out.throughfallDepth = throughfallDepth; out.wettedCellCount = wettedCellCount;
}

/**
 * Wakes every 16×16 tile holding a cell with `h > 0`, plus its four neighbours — the same final tile flags as
 * calling `markCellActive(…, 'cardinal')` for each such cell in row-major order: a wet tile always ends at
 * TILE_ACTIVE and a neighbour only ever moves from TILE_INACTIVE to TILE_ACTIVE, so the order of the calls
 * cannot matter. Scanning per tile and stopping at its first wet cell replaces up to one call per cell.
 */
export function activateTilesWithWetCells(arena: SimStateArena): void {
  const { nx, ny } = arena.config;
  const { h, activeTiles } = arena;
  const tilesX = nx >> 4; const tilesY = ny >> 4;
  for (let ty = 0; ty < tilesY; ty++) {
    for (let tx = 0; tx < tilesX; tx++) {
      let wet = false;
      for (let ly = 0; ly < 16 && !wet; ly++) {
        const row = ((ty << 4) + ly) * nx + (tx << 4);
        for (let lx = 0; lx < 16; lx++) if (h[row + lx]! > 0) { wet = true; break; }
      }
      if (wet) markTileActive(activeTiles, tilesX, tilesY, tx, ty, 'cardinal');
    }
  }
}
