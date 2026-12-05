import { type ArenaFieldAllocator, type GridConfig, type SimStateArena } from '../../state/arena';
import { type HydroKernels } from '../hydroKernels';
import { type CflScanOut } from '../../swe/friction';
import { GRAVITY, type FaceFluxOut } from '../../swe/hllFlux';
import { JS_SWE_KERNELS, type SweKernels } from '../../swe/sweKernelsJs';
import { assembleWasmModule } from './wasmBinary';
import { buildCbrtCorrectlyRounded, buildCbrtMidSign } from './cbrtCorrectlyRounded';
import { buildCbrt, buildCflScan, buildClearScratch, buildConservativeUpdate, buildFriction } from './sweCellKernels';
import { buildFluxAccumulate } from './sweFluxKernel';
import { buildWetTileScan } from './sweTileKernel';
import { buildRainInterception, buildSnowPresence } from './rainKernelWasm';
import {
  BumpAllocator, PAGE_BYTES, RESULT_PTR, estimateWasmSweBytes, scanWetTilesJs, type WasmMemoryTier,
} from './wasmMemoryLayout';
import { checkCbrtParity } from './wasmParityProbe';
import { createWasmRainKernel, createWasmSnowScanner, type RainWasmExports } from './wasmRainAdapter';
import { buildLateralEstimate, buildLateralSubstep } from './lateralKernelWasm';
import { buildLateralSweep } from './lateralSweepWasm';
import { buildMarkCell } from './soilWasmShared';
import { createWasmSoilKernels, reserveSoilRegions, type SoilWasmExports } from './wasmSoilAdapter';

export { estimateWasmSweBytes, type WasmMemoryTier };

/**
 * WebAssembly SWE runtime: one fixed-size linear memory per loaded grid that holds the arena's SWE
 * hot fields — and, since Session 27, the rain/canopy fields (zero-copy — TypeScript code keeps using the
 * same Float32Array views) — plus the compiled bit-exact kernels. Memory never grows, so views are never
 * detached. Layout and allocator: `wasmMemoryLayout.ts`.
 */

interface SweWasmExports extends RainWasmExports, SoilWasmExports {
  cbrt(x: number): number;
  cbrtFdlibm(x: number): number;
  cbrtCr(x: number): number;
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

/**
 * Which cube root the module's `cbrt` (function 0, used by the friction kernel) is: fdlibm (older V8, Node 24)
 * or correctly rounded (newer V8 = llvm-libc, e.g. Chrome 158). The runtime picks the one that matches this
 * engine's `Math.cbrt` bit for bit (Session 27); if neither does, the TypeScript backend is used.
 */
export type WasmCbrtVariant = 'fdlibm' | 'correctly-rounded';
const CBRT_VARIANTS: readonly WasmCbrtVariant[] = ['fdlibm', 'correctly-rounded'];

let cachedModule: WebAssembly.Module | null = null;
let cachedVariant: WasmCbrtVariant | null = null;
let cachedModuleError: string | null = null;

/** Builds the kernel module bytes (deterministic; exposed for size/validity tests). */
export function buildSweWasmBytes(variant: WasmCbrtVariant = 'fdlibm'): Uint8Array {
  return assembleWasmModule(
    [
      // 0: active cbrt · 1: fdlibm helper · 2: exact midpoint sign · 3: correctly rounded cbrt
      variant === 'fdlibm' ? buildCbrt('cbrt') : buildCbrtCorrectlyRounded('cbrt', 1, 2),
      buildCbrt('cbrtFdlibm'), buildCbrtMidSign(), buildCbrtCorrectlyRounded('cbrtCr', 1, 2),
      buildCflScan(), buildClearScratch(), buildFluxAccumulate(), buildConservativeUpdate(), buildFriction(),
      buildWetTileScan(), buildRainInterception(), buildSnowPresence(),
      // Session 27.1 lateral-flow kernels — 12: tile marker · 13: face sweep · 14: estimate · 15: substep
      buildMarkCell(), buildLateralSweep(), buildLateralEstimate(), buildLateralSubstep(13, 12),
    ],
    { module: 'env', name: 'memory', minPages: 1 },
  );
}

function getModule(): WebAssembly.Module | null {
  if (cachedModule || cachedModuleError) return cachedModule;
  const reasons: string[] = [];
  try {
    if (typeof WebAssembly !== 'object' || typeof WebAssembly.Module !== 'function') throw new Error('WebAssembly unavailable');
    for (const variant of CBRT_VARIANTS) {
      const module = new WebAssembly.Module(buildSweWasmBytes(variant) as BufferSource);
      const probe = new WebAssembly.Instance(module, { env: { memory: new WebAssembly.Memory({ initial: 1, maximum: 1 }) } });
      const reason = checkCbrtParity((probe.exports as unknown as SweWasmExports).cbrt);
      if (reason === null) { cachedModule = module; cachedVariant = variant; return module; }
      reasons.push(`${variant}: ${reason}`);
    }
    throw new Error(`No WebAssembly cube root matches Math.cbrt here (${reasons.join('; ')})`);
  } catch (err) {
    cachedModuleError = err instanceof Error ? err.message : String(err);
  }
  return cachedModule;
}

/** True when this JS engine can compile and run the SWE kernels (WebAssembly + bulk memory) and its Math.cbrt matches a port. */
export function isWasmSweSupported(): boolean { return getModule() !== null; }
export function getWasmSweUnsupportedReason(): string | null { getModule(); return cachedModuleError; }
/** The cube-root variant chosen for this engine (null when WebAssembly is not used). */
export function getWasmCbrtVariant(): WasmCbrtVariant | null { getModule(); return cachedVariant; }

/** Kernel adapter: passes byte offsets of the arena views; falls back to the JS reference if a view is foreign. */
class WasmSweKernels implements SweKernels {
  readonly id = 'wasm';
  private readonly result: Float64Array;
  constructor(
    private readonly ex: SweWasmExports, private readonly buffer: ArrayBuffer,
    readonly hydro?: HydroKernels,
  ) {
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
  /** Pass to `createSimStateArena` / `hydrateScenarioToArena` so the SWE (+ canopy) fields live in WASM memory. */
  readonly allocator: ArenaFieldAllocator;
  readonly kernels: SweKernels & { owns(arena: SimStateArena): boolean };
  readonly memoryBytes: number;
  /** Which arena fields the memory holds; `'swe+canopy'` also runs rain/interception + the snow pre-scan in WebAssembly, `'swe+canopy+soil'` also lateral Darcy flow. */
  readonly tier: WasmMemoryTier;
  /** The active WebAssembly cbrt (exposed so tests can prove bit parity with Math.cbrt). */
  readonly cbrt: (x: number) => number;
  /** Which cube root the friction kernel uses on this engine (Session 27). */
  readonly cbrtVariant: WasmCbrtVariant;
  /** Both ports, for tests: fdlibm and correctly rounded. */
  readonly cbrtFdlibm: (x: number) => number;
  readonly cbrtCorrectlyRounded: (x: number) => number;
}

export interface WasmSweRuntimeOptions {
  /** Also host the rain/canopy fields and the rain kernel (default true). */
  readonly canopy?: boolean;
  /** Also host the soil fields and the lateral-flow kernel (default true; needs `canopy`). */
  readonly soil?: boolean;
}

function allocateMemory(config: GridConfig, tier: WasmMemoryTier): WebAssembly.Memory {
  const pages = Math.ceil(estimateWasmSweBytes(config, tier) / PAGE_BYTES);
  return new WebAssembly.Memory({ initial: pages, maximum: pages });
}

/**
 * Creates a runtime sized for `config`; returns null when WebAssembly is unavailable (caller keeps cpu-ts).
 * If the larger SWE + canopy memory cannot be reserved, it quietly falls back to SWE-only memory (rain then
 * runs in TypeScript — same results, only slower).
 */
export function createWasmSweRuntime(config: GridConfig, options: WasmSweRuntimeOptions = {}): WasmSweRuntime | null {
  const module = getModule();
  if (!module) return null;
  const tiers: WasmMemoryTier[] = options.canopy === false ? ['swe']
    : options.soil === false ? ['swe+canopy', 'swe'] : ['swe+canopy+soil', 'swe+canopy', 'swe'];
  let tier: WasmMemoryTier = 'swe';
  let memory: WebAssembly.Memory | null = null;
  for (const t of tiers) {
    try { memory = allocateMemory(config, t); tier = t; break; } catch (err) { if (t === 'swe') throw err; }
  }
  if (!memory) return null;
  const instance = new WebAssembly.Instance(module, { env: { memory } });
  const buffer = memory.buffer;
  const ex = instance.exports as unknown as SweWasmExports;
  const allocator = new BumpAllocator(buffer, tier);
  const cells = config.nx * config.ny;
  const hydro: HydroKernels | undefined = tier !== 'swe'
    ? {
      rainInterception: createWasmRainKernel(ex, buffer, allocator.take(cells), cells), snowPresence: createWasmSnowScanner(ex, buffer),
      ...(tier === 'swe+canopy+soil' ? createWasmSoilKernels(ex, buffer, reserveSoilRegions((b) => allocator.take(b))) : {}),
    }
    : undefined;
  return {
    cbrt: (x: number): number => ex.cbrt(x),
    cbrtVariant: cachedVariant ?? 'fdlibm',
    cbrtFdlibm: (x: number): number => ex.cbrtFdlibm(x),
    cbrtCorrectlyRounded: (x: number): number => ex.cbrtCr(x),
    allocator,
    kernels: new WasmSweKernels(ex, buffer, hydro),
    memoryBytes: buffer.byteLength,
    tier,
  };
}
