import { type SimStateArena } from '../../state/arena';
import { MAT_FC_F32, MAT_RES_THETA, type LateralFlowWorkspace } from '../../subsurface/darcyFlux';
import { type SubsurfaceCarryState } from '../../subsurface/infiltration';
import { type LateralFlowKernel } from '../../subsurface/soilKernels';
import { SOIL_TABLE_ENTRIES } from './soilWasmShared';

/** Exports of the Session 27.1 lateral-flow kernels (`lateralKernelWasm.ts`). */
export interface SoilWasmExports {
  lateralEstimate(
    cellCount: number, nLayers: number, pDz: number, pPor: number, pKs: number, pTheta: number, pTPrev: number,
    pTBuf: number, pMat: number, pResT: number, pFcT: number, matLen: number, aniso: number, pOut: number,
  ): number;
  lateralSubstep(
    nx: number, ny: number, nLayers: number, pZ: number, pH: number, pHPrev: number, pHBuf: number,
    pDz: number, pPor: number, pKs: number, pTheta: number, pTPrev: number, pTBuf: number, pMat: number,
    pResT: number, pFcT: number, matLen: number, pZTop: number, pHead: number, pHSat: number, pWDrain: number,
    pScale: number, pNet: number, pSatAbove: number, pDirty: number, pExfil: number, pAct: number,
    couple: number, anisoDtOverDx2: number, activate: number, pOut: number,
  ): void;
}

/** Reserved regions of the soil kernels inside the runtime's memory. */
export interface SoilRegions {
  readonly tables: number; readonly out: number;
}

/** Bytes per region; `take` is the runtime allocator's reservation function. */
export function reserveSoilRegions(take: (bytes: number) => number): SoilRegions {
  return {
    tables: take(2 * SOIL_TABLE_ENTRIES * 8), out: take(8 * 8),
  };
}

/**
 * JavaScript side of the WebAssembly lateral-flow kernel (Session 27.1). Copies the material tables once (NaN past
 * the last material, so an unknown id compares false exactly like `undefined` in TypeScript) and declines for
 * any array outside this memory, so the caller runs the TypeScript loops instead.
 */
export function createWasmSoilKernels(
  ex: SoilWasmExports, buffer: ArrayBuffer, r: SoilRegions,
): { lateralFlow: LateralFlowKernel } {
  const matLen = MAT_RES_THETA.length;
  const pRes = r.tables; const pFc = r.tables + SOIL_TABLE_ENTRIES * 8;
  const res = new Float64Array(buffer, pRes, SOIL_TABLE_ENTRIES); res.fill(Number.NaN); res.set(MAT_RES_THETA);
  const fc = new Float64Array(buffer, pFc, SOIL_TABLE_ENTRIES); fc.fill(Number.NaN); fc.set(MAT_FC_F32);
  const out = new Float64Array(buffer, r.out, 8);

  const ownsSoil = (a: SimStateArena, c: SubsurfaceCarryState): boolean => {
    const b = buffer;
    return a.layerDz.buffer === b && a.layerPorosity.buffer === b && a.layerKs.buffer === b && a.layerTheta.buffer === b &&
      a.layerMatId.buffer === b && c.thetaPrev.buffer === b && c.thetaCarry.buffer === b && a.h.buffer === b &&
      c.hPrev.buffer === b && c.hCarry.buffer === b && a.activeTiles.buffer === b;
  };
  const ownsWs = (ws: LateralFlowWorkspace): boolean => {
    const b = buffer;
    return ws.zTop.buffer === b && ws.head.buffer === b && ws.hSat.buffer === b && ws.wDrain.buffer === b &&
      ws.scaleOrOut.buffer === b && ws.netDeltaW.buffer === b && ws.satAbove.buffer === b &&
      ws.cellDirty.buffer === b && ws.exfilCells.buffer === b;
  };

  const lateralFlow: LateralFlowKernel = (a, ws, c) => {
    if (!ownsSoil(a, c) || !ownsWs(ws) || a.z.buffer !== buffer) return null;
    const { nx, ny, nLayers, dx } = a.config;
    const soil = [a.layerDz.byteOffset, a.layerPorosity.byteOffset, a.layerKs.byteOffset, a.layerTheta.byteOffset,
      c.thetaPrev.byteOffset, c.thetaCarry.byteOffset, a.layerMatId.byteOffset, pRes, pFc, matLen] as const;
    return {
      estimate(params, est) {
        est.anyActive = ex.lateralEstimate(a.cellCount, nLayers, ...soil, params.horizontalAnisotropy, r.out) !== 0;
        est.maxDiff = out[0]!;
      },
      substep(params, dtOverDx, activateTiles, sums) {
        ex.lateralSubstep(
          nx, ny, nLayers, a.z.byteOffset, a.h.byteOffset, c.hPrev.byteOffset, c.hCarry.byteOffset, ...soil,
          ws.zTop.byteOffset, ws.head.byteOffset, ws.hSat.byteOffset, ws.wDrain.byteOffset, ws.scaleOrOut.byteOffset,
          ws.netDeltaW.byteOffset, ws.satAbove.byteOffset, ws.cellDirty.byteOffset, ws.exfilCells.byteOffset,
          a.activeTiles.byteOffset, params.coupleSurfaceHead ? 1 : 0, (params.horizontalAnisotropy * dtOverDx) / dx,
          activateTiles ? 1 : 0, r.out,
        );
        sums.lateralDepth = out[0]!; sums.upwardDepth = out[1]!; sums.exfilDepth = out[2]!;
      },
    };
  };

  return { lateralFlow };
}
