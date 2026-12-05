import { type DomainMaskState } from '../../state/domainTypes';
import { type SnowPresenceScanner } from '../../v2/snowPresence';
import { VEG_CANOPY_K_INT_M, type RainInterceptionKernel } from '../../vegetation/rainKernel';
import { RAIN_SUMS_PTR, VEG_TABLE_MAX, VEG_TABLE_PTR } from './wasmMemoryLayout';

export interface RainWasmExports {
  rainInterception(
    cellCount: number, pLai: number, pVeg: number, pCan: number, pSPrev: number, pSBuf: number,
    pH: number, pHPrev: number, pHBuf: number, pMask: number, useMask: number, rainDepthM: number,
    pTable: number, vegLen: number, pRes: number,
  ): number;
  snowPresence(cellCount: number, pSnow: number, pCarry: number, useCarry: number, pZ: number, useZ: number, coldZ: number): number;
}

/** WebAssembly `stepSnow` pre-scan; null (→ TypeScript scan) for arrays outside this memory. */
export function createWasmSnowScanner(ex: RainWasmExports, buffer: ArrayBuffer): SnowPresenceScanner {
  return (arena, snowCarry, coldZ) => {
    if (arena.snowSwe.buffer !== buffer || arena.z.buffer !== buffer || (snowCarry !== null && snowCarry.buffer !== buffer)) return null;
    return ex.snowPresence(
      arena.cellCount, arena.snowSwe.byteOffset, snowCarry?.byteOffset ?? 0, snowCarry !== null ? 1 : 0,
      arena.z.byteOffset, coldZ !== null ? 1 : 0, coldZ ?? 0,
    ) !== 0;
  };
}

/**
 * JavaScript side of the WebAssembly rain kernel (Session 27). Copies the canopy `k_int` table into the
 * header once, keeps a copy of the map's domain mask in a reserved region (refreshed whenever a new mask
 * state is installed — installed masks are never edited in place), and declines (returns false) for any
 * array that does not live in this memory, so the caller runs the TypeScript loop instead.
 */
export function createWasmRainKernel(
  ex: RainWasmExports, buffer: ArrayBuffer, maskPtr: number, maskCells: number,
): RainInterceptionKernel {
  if (VEG_CANOPY_K_INT_M.length > VEG_TABLE_MAX) throw new RangeError('Too many vegetation types for the WASM table');
  new Float64Array(buffer, VEG_TABLE_PTR, VEG_CANOPY_K_INT_M.length).set(VEG_CANOPY_K_INT_M);
  const sums = new Float64Array(buffer, RAIN_SUMS_PTR, 3);
  const maskCopy = new Uint8Array(buffer, maskPtr, maskCells);
  let maskOwner: DomainMaskState | null = null;

  return (arena, rainDepthM, sPrev, sBuf, hPrev, hBuf, out) => {
    const b = buffer;
    if (
      arena.cellCount !== maskCells || arena.lai.buffer !== b || arena.vegType.buffer !== b ||
      arena.canopyStorage.buffer !== b || arena.h.buffer !== b || sPrev.buffer !== b || sBuf.buffer !== b ||
      hPrev.buffer !== b || hBuf.buffer !== b
    ) return false;
    const st = arena.domain.state;
    if (st !== null && st !== maskOwner) { maskCopy.set(st.mask); maskOwner = st; }
    out.wettedCellCount = ex.rainInterception(
      arena.cellCount, arena.lai.byteOffset, arena.vegType.byteOffset, arena.canopyStorage.byteOffset,
      sPrev.byteOffset, sBuf.byteOffset, arena.h.byteOffset, hPrev.byteOffset, hBuf.byteOffset,
      maskPtr, st !== null ? 1 : 0, rainDepthM, VEG_TABLE_PTR, VEG_CANOPY_K_INT_M.length, RAIN_SUMS_PTR,
    );
    out.totalRainDepth = sums[0]!; out.interceptedDepth = sums[1]!; out.throughfallDepth = sums[2]!;
    return true;
  };
}
