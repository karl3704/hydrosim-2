import { TILE_CORE_MARKER, TILE_INACTIVE } from '../../state/tileMask';
import { TILE_SIZE, type ArenaFieldAllocator, type GridConfig, type SimStateArena } from '../../state/arena';
import { type CflScanOut } from '../../swe/friction';
import { GRAVITY, type FaceFluxOut } from '../../swe/hllFlux';
import { JS_SWE_KERNELS, type SweKernels } from '../../swe/sweKernelsJs';
import { assembleWasmModule } from './wasmBinary';
import { buildCbrt, buildCflScan, buildClearScratch, buildConservativeUpdate, buildFriction } from './sweCellKernels';
import { buildFluxAccumulate } from './sweFluxKernel';
import { buildWetTileScan } from './sweTileKernel';

/**
 * WebAssembly SWE runtime: one fixed-size linear memory per loaded grid that holds the arena's SWE
 * hot fields (zero-copy — TypeScript code keeps using the same Float32Array views), plus the compiled
 * bit-exact kernels. Memory never grows, so views are never detached.
 */

const PAGE_BYTES = 65_536;
const ALIGN = 16;
/** Byte offset of the f64 result slot (CFL max |u|^2); the bump allocator starts after it. */
const RESULT_PTR = 0;
const HEADER_BYTES = 64;

interface SweWasmExports {
  cbrt(x: number): number;
  cflScan(nx: number, tx: number, ty: number, pAct: number, pH: number, pQx: number, pQy: number, pRes: number, init: number): number;
  clearScratch(nx: number, tx: number, ty: number, pAct: number, pA: number, pB: number, pC: number): void;
  fluxAccumulate(
    nx: number, tx: number, ty: number, pAct: number, pZ: number, pH: number, pQx: number, pQy: number,
    pBX: number, pBY: number, pSH: number, pSQx: number, pSQy: number,
  ): void;
  conservativeUpdate(
    nx: number, tx: number, ty: number, pAct: number, pH: number, pQx: number, pQy: number,
    pSH: number, pSQx: number, pSQy: number, pCarry: number, pPrev: number, useCarry: number, dtOverDx: number,
  ): number;
  friction(nx: number, tx: number, ty: number, pAct: number, pH: number, pQx: number, pQy: number, pN: number, dtG: number): number;
  wetTileScan(nx: number, tx: number, ty: number, pAct: number, pH: number, pQx: number, pQy: number, wetEps: number): void;
}

/** TypeScript fallback for foreign arenas: same marking as rebuildActiveTiles' built-in scan. */
function scanWetTilesJs(arena: SimStateArena, wetEps: number): void {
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

let cachedModule: WebAssembly.Module | null = null;
let cachedModuleError: string | null = null;

/** Builds the kernel module bytes (deterministic; exposed for size/validity tests). */
export function buildSweWasmBytes(): Uint8Array {
  return assembleWasmModule(
    [
      buildCbrt(), buildCflScan(), buildClearScratch(), buildFluxAccumulate(), buildConservativeUpdate(), buildFriction(),
      buildWetTileScan(),
    ],
    { module: 'env', name: 'memory', minPages: 1 },
  );
}

function getModule(): WebAssembly.Module | null {
  if (cachedModule || cachedModuleError) return cachedModule;
  try {
    if (typeof WebAssembly !== 'object' || typeof WebAssembly.Module !== 'function') throw new Error('WebAssembly unavailable');
    cachedModule = new WebAssembly.Module(buildSweWasmBytes() as BufferSource);
  } catch (err) {
    cachedModuleError = err instanceof Error ? err.message : String(err);
  }
  return cachedModule;
}

/** True when this JS engine can compile and run the SWE kernels (WebAssembly + bulk memory). */
export function isWasmSweSupported(): boolean { return getModule() !== null; }
export function getWasmSweUnsupportedReason(): string | null { getModule(); return cachedModuleError; }

/** Bytes of SWE fields an arena (+ one engine depth-carry pair) needs for `config`. */
export function estimateWasmSweBytes(config: GridConfig): number {
  const cells = config.nx * config.ny;
  const tiles = (config.nx / TILE_SIZE) * (config.ny / TILE_SIZE);
  const f32Arrays = 10 * cells + (config.nx + 1) * config.ny + config.nx * (config.ny + 1);
  return HEADER_BYTES + f32Arrays * 4 + tiles + 16 * ALIGN;
}

class BumpAllocator implements ArenaFieldAllocator {
  private next = HEADER_BYTES;
  constructor(private readonly buffer: ArrayBuffer) {}
  private take(bytes: number): number {
    const at = Math.ceil(this.next / ALIGN) * ALIGN;
    if (at + bytes > this.buffer.byteLength) throw new RangeError('WASM SWE memory exhausted');
    this.next = at + bytes;
    return at;
  }
  float32(length: number): Float32Array { return new Float32Array(this.buffer, this.take(length * 4), length); }
  uint8(length: number): Uint8Array { return new Uint8Array(this.buffer, this.take(length), length); }
}

/** Kernel adapter: passes byte offsets of the arena views; falls back to the JS reference if a view is foreign. */
class WasmSweKernels implements SweKernels {
  readonly id = 'wasm';
  private readonly result: Float64Array;
  constructor(private readonly ex: SweWasmExports, private readonly buffer: ArrayBuffer) {
    this.result = new Float64Array(buffer, RESULT_PTR, 1);
  }

  /** Wet-tile scan for rebuildActiveTiles (arrow property so it can be passed around unbound). */
  readonly wetScanner = (arena: SimStateArena, wetEps: number): void => {
    const { nx, ny } = arena.config;
    if (!this.owns(arena)) { scanWetTilesJs(arena, wetEps); return; }
    this.ex.wetTileScan(nx, nx >> 4, ny >> 4, arena.activeTiles.byteOffset, arena.h.byteOffset, arena.qx.byteOffset, arena.qy.byteOffset, wetEps);
  };

  /** True when every SWE field of `arena` lives in this runtime's memory. */
  owns(arena: SimStateArena): boolean {
    const b = this.buffer;
    return arena.h.buffer === b && arena.z.buffer === b && arena.qx.buffer === b && arena.qy.buffer === b &&
      arena.manningN.buffer === b && arena.barrierX.buffer === b && arena.barrierY.buffer === b &&
      arena.activeTiles.buffer === b && arena.scratchFluxH.buffer === b && arena.scratchFluxQx.buffer === b &&
      arena.scratchFluxQy.buffer === b;
  }

  cflScan(arena: SimStateArena, init: number, out: CflScanOut): void {
    if (!this.owns(arena)) { JS_SWE_KERNELS.cflScan(arena, init, out); return; }
    const { nx, ny } = arena.config;
    out.maxWaveSpeed = this.ex.cflScan(
      nx, nx >> 4, ny >> 4, arena.activeTiles.byteOffset, arena.h.byteOffset, arena.qx.byteOffset, arena.qy.byteOffset, RESULT_PTR, init,
    );
    out.maxVelSq = this.result[0]!;
  }

  clearScratch(arena: SimStateArena): void {
    if (!this.owns(arena)) { JS_SWE_KERNELS.clearScratch(arena); return; }
    const { nx, ny } = arena.config;
    this.ex.clearScratch(
      nx, nx >> 4, ny >> 4, arena.activeTiles.byteOffset,
      arena.scratchFluxH.byteOffset, arena.scratchFluxQx.byteOffset, arena.scratchFluxQy.byteOffset,
    );
  }

  accumulateFluxes(arena: SimStateArena, fluxOut: FaceFluxOut): void {
    if (!this.owns(arena)) { JS_SWE_KERNELS.accumulateFluxes(arena, fluxOut); return; }
    const { nx, ny } = arena.config;
    this.ex.fluxAccumulate(
      nx, nx >> 4, ny >> 4, arena.activeTiles.byteOffset, arena.z.byteOffset, arena.h.byteOffset,
      arena.qx.byteOffset, arena.qy.byteOffset, arena.barrierX.byteOffset, arena.barrierY.byteOffset,
      arena.scratchFluxH.byteOffset, arena.scratchFluxQx.byteOffset, arena.scratchFluxQy.byteOffset,
    );
  }

  conservativeUpdate(arena: SimStateArena, dt: number, hCarry?: Float32Array, hPrev?: Float32Array): number {
    const useCarry = hCarry !== undefined && hPrev !== undefined;
    if (!this.owns(arena) || (useCarry && (hCarry.buffer !== this.buffer || hPrev.buffer !== this.buffer))) {
      return JS_SWE_KERNELS.conservativeUpdate(arena, dt, hCarry, hPrev);
    }
    const { nx, ny, dx } = arena.config;
    const sum = this.ex.conservativeUpdate(
      nx, nx >> 4, ny >> 4, arena.activeTiles.byteOffset, arena.h.byteOffset, arena.qx.byteOffset, arena.qy.byteOffset,
      arena.scratchFluxH.byteOffset, arena.scratchFluxQx.byteOffset, arena.scratchFluxQy.byteOffset,
      useCarry ? hCarry.byteOffset : 0, useCarry ? hPrev.byteOffset : 0, useCarry ? 1 : 0, dt / dx,
    );
    return sum * dx * dx;
  }

  friction(arena: SimStateArena, dt: number): number {
    if (!this.owns(arena)) return JS_SWE_KERNELS.friction(arena, dt);
    const { nx, ny } = arena.config;
    const maxVelSq = this.ex.friction(
      nx, nx >> 4, ny >> 4, arena.activeTiles.byteOffset, arena.h.byteOffset, arena.qx.byteOffset, arena.qy.byteOffset,
      arena.manningN.byteOffset, dt * GRAVITY,
    );
    return Math.sqrt(maxVelSq);
  }
}

export interface WasmSweRuntime {
  /** Pass to `createSimStateArena` / `hydrateScenarioToArena` so the SWE fields live in WASM memory. */
  readonly allocator: ArenaFieldAllocator;
  readonly kernels: SweKernels & { owns(arena: SimStateArena): boolean };
  readonly memoryBytes: number;
  /** The WebAssembly fdlibm cbrt port (exposed so tests can prove bit parity with Math.cbrt). */
  readonly cbrt: (x: number) => number;
}

/** Creates a runtime sized for `config`; returns null when WebAssembly is unavailable (caller keeps cpu-ts). */
export function createWasmSweRuntime(config: GridConfig): WasmSweRuntime | null {
  const module = getModule();
  if (!module) return null;
  const pages = Math.ceil(estimateWasmSweBytes(config) / PAGE_BYTES);
  const memory = new WebAssembly.Memory({ initial: pages, maximum: pages });
  const instance = new WebAssembly.Instance(module, { env: { memory } });
  const buffer = memory.buffer;
  const ex = instance.exports as unknown as SweWasmExports;
  return {
    cbrt: (x: number): number => ex.cbrt(x),
    allocator: new BumpAllocator(buffer),
    kernels: new WasmSweKernels(ex, buffer),
    memoryBytes: buffer.byteLength,
  };
}
