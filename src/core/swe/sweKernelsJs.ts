import { TILE_SIZE, barrierXIndex, barrierYIndex, type SimStateArena } from '../state/arena';
import { TILE_INACTIVE, type WetTileScanner } from '../state/tileMask';
import { type HydroKernels } from '../engine/hydroKernels';
import { applyManningFrictionActiveTiles, scanCflActiveTiles, type CflScanOut } from './friction';
import { computeAudusseHllFaceFlux, type FaceFluxOut } from './hllFlux';

/**
 * The O(N) per-step SWE kernels behind every tiled compute backend. `stepSwe` owns the orchestration
 * (tile rebuild, CFL clamp, boundary fluxes, mass ledger); a backend only swaps these five loops.
 * Contract: an alternative implementation (e.g. WebAssembly) MUST reproduce the TypeScript reference
 * below bit for bit — same operation order, same Float32 rounding points, same tile/face order.
 */
export interface SweKernels {
  readonly id: string;
  /** Max wave speed from `initMaxWaveSpeed` plus max |u|^2 over active wet cells. */
  cflScan(arena: SimStateArena, initMaxWaveSpeed: number, out: CflScanOut): void;
  /** Zeroes scratchFluxH/Qx/Qy on active tiles. */
  clearScratch(arena: SimStateArena): void;
  /** Accumulates interior X/Y face fluxes of active tiles into the scratch arrays. */
  accumulateFluxes(arena: SimStateArena, fluxOut: FaceFluxOut): void;
  /** Conservative depth/momentum update; returns clamped negative depth volume [m^3]. */
  conservativeUpdate(arena: SimStateArena, dt: number, hCarry?: Float32Array, hPrev?: Float32Array): number;
  /** Semi-implicit Manning friction; returns the max post-friction velocity [m/s]. */
  friction(arena: SimStateArena, dt: number): number;
  /** Optional accelerated wet-tile scan for `rebuildActiveTiles` (absent = TypeScript scan). */
  readonly wetScanner?: WetTileScanner;
  /** Optional accelerated hydrology loops (Session 27: rain/interception, snow pre-scan; absent = TypeScript). */
  readonly hydro?: HydroKernels;
}

export function clearActiveTileScratch(arena: SimStateArena): void {
  const { nx, ny } = arena.config;
  const tilesX = nx >> 4;
  const tilesY = ny >> 4;
  const { activeTiles, scratchFluxH, scratchFluxQx, scratchFluxQy } = arena;
  for (let ty = 0; ty < tilesY; ty++) {
    const y0 = ty << 4;
    for (let tx = 0; tx < tilesX; tx++) {
      if (activeTiles[ty * tilesX + tx] === TILE_INACTIVE) continue;
      const x0 = tx << 4;
      for (let ly = 0; ly < TILE_SIZE; ly++) {
        const start = (y0 + ly) * nx + x0;
        scratchFluxH.fill(0, start, start + TILE_SIZE);
        scratchFluxQx.fill(0, start, start + TILE_SIZE);
        scratchFluxQy.fill(0, start, start + TILE_SIZE);
      }
    }
  }
}

/** Evaluates interior X/Y faces owned by active 16x16 tiles (zero overlap, zero gaps). */
export function accumulateInteriorFluxes(arena: SimStateArena, fluxOut: FaceFluxOut): void {
  const { nx, ny } = arena.config;
  const tilesX = nx >> 4;
  const tilesY = ny >> 4;
  const { activeTiles, z, h, qx, qy, barrierX, barrierY, scratchFluxH, scratchFluxQx, scratchFluxQy } = arena;

  for (let ty = 0; ty < tilesY; ty++) {
    const y0 = ty << 4;
    const y1 = y0 + TILE_SIZE;
    const fyStart = y0 === 0 ? 1 : y0;
    for (let tx = 0; tx < tilesX; tx++) {
      if (activeTiles[ty * tilesX + tx] === TILE_INACTIVE) continue;
      const x0 = tx << 4;
      const x1 = x0 + TILE_SIZE;
      const fxStart = x0 === 0 ? 1 : x0;

      for (let y = y0; y < y1; y++) {
        const row = y * nx;
        const bRow = barrierXIndex(nx, 0, y);
        for (let fx = fxStart; fx < x1; fx++) {
          const iL = row + fx - 1;
          const iR = iL + 1;
          const hL = h[iL]!;
          const hR = h[iR]!;
          if (hL <= 0 && hR <= 0) continue;
          computeAudusseHllFaceFlux(
            z[iL]!, hL, qx[iL]!, qy[iL]!,
            z[iR]!, hR, qx[iR]!, qy[iR]!,
            barrierX[bRow + fx]!,
            fluxOut,
          );
          scratchFluxH[iL] = scratchFluxH[iL]! - fluxOut.fh;
          scratchFluxH[iR] = scratchFluxH[iR]! + fluxOut.fh;
          scratchFluxQx[iL] = scratchFluxQx[iL]! + Math.fround(-fluxOut.fqn + fluxOut.srcL);
          scratchFluxQx[iR] = scratchFluxQx[iR]! + Math.fround(fluxOut.fqn + fluxOut.srcR);
          scratchFluxQy[iL] = scratchFluxQy[iL]! - fluxOut.fqt;
          scratchFluxQy[iR] = scratchFluxQy[iR]! + fluxOut.fqt;
        }
      }

      for (let fy = fyStart; fy < y1; fy++) {
        const rowN = (fy - 1) * nx;
        const rowS = fy * nx;
        const bRow = barrierYIndex(nx, 0, fy);
        for (let x = x0; x < x1; x++) {
          const iN = rowN + x;
          const iS = rowS + x;
          const hN = h[iN]!;
          const hS = h[iS]!;
          if (hN <= 0 && hS <= 0) continue;
          computeAudusseHllFaceFlux(
            z[iN]!, hN, qy[iN]!, qx[iN]!,
            z[iS]!, hS, qy[iS]!, qx[iS]!,
            barrierY[bRow + x]!,
            fluxOut,
          );
          scratchFluxH[iN] = scratchFluxH[iN]! - fluxOut.fh;
          scratchFluxH[iS] = scratchFluxH[iS]! + fluxOut.fh;
          scratchFluxQy[iN] = scratchFluxQy[iN]! + Math.fround(-fluxOut.fqn + fluxOut.srcL);
          scratchFluxQy[iS] = scratchFluxQy[iS]! + Math.fround(fluxOut.fqn + fluxOut.srcR);
          scratchFluxQx[iN] = scratchFluxQx[iN]! - fluxOut.fqt;
          scratchFluxQx[iS] = scratchFluxQx[iS]! + fluxOut.fqt;
        }
      }
    }
  }
}

export function applyConservativeUpdateActiveTiles(
  arena: SimStateArena,
  dt: number,
  hCarry?: Float32Array,
  hPrev?: Float32Array,
): number {
  const { nx, ny, dx } = arena.config;
  const tilesX = nx >> 4;
  const tilesY = ny >> 4;
  const dtOverDx = dt / dx;
  const { activeTiles, h, qx, qy, scratchFluxH, scratchFluxQx, scratchFluxQy } = arena;
  const useCarry = hCarry !== undefined && hPrev !== undefined;
  let clampedNegDepthSum = 0;

  for (let ty = 0; ty < tilesY; ty++) {
    const y0 = ty << 4;
    for (let tx = 0; tx < tilesX; tx++) {
      if (activeTiles[ty * tilesX + tx] === TILE_INACTIVE) continue;
      const x0 = tx << 4;
      for (let ly = 0; ly < TILE_SIZE; ly++) {
        const row = (y0 + ly) * nx + x0;
        for (let lx = 0; lx < TILE_SIZE; lx++) {
          const idx = row + lx;
          const hCur = h[idx]!;
          const carry = useCarry && hCur === hPrev[idx]! ? hCarry[idx]! : 0;
          const exactH = hCur + carry + dtOverDx * scratchFluxH[idx]!;
          if (exactH <= 0) {
            if (exactH < 0) clampedNegDepthSum -= exactH;
            h[idx] = 0;
            if (useCarry) { hPrev[idx] = 0; hCarry[idx] = 0; }
            qx[idx] = 0;
            qy[idx] = 0;
          } else {
            const hNext = Math.fround(exactH);
            h[idx] = hNext;
            if (useCarry) { hPrev[idx] = hNext; hCarry[idx] = exactH - hNext; }
            qx[idx] = qx[idx]! + dtOverDx * scratchFluxQx[idx]!;
            qy[idx] = qy[idx]! + dtOverDx * scratchFluxQy[idx]!;
          }
        }
      }
    }
  }
  return clampedNegDepthSum * dx * dx;
}

/** Canonical TypeScript kernels (the bit-exact reference for all other backends). */
export const JS_SWE_KERNELS: SweKernels = Object.freeze({
  id: 'cpu-ts',
  cflScan: scanCflActiveTiles,
  clearScratch: clearActiveTileScratch,
  accumulateFluxes: accumulateInteriorFluxes,
  conservativeUpdate: applyConservativeUpdateActiveTiles,
  friction: applyManningFrictionActiveTiles,
});
