import { type SimStateArena } from '../state/arena';
import { TiledSweBackend, type CpuTsBackendOptions } from '../swe/stepSwe';
import { type WasmSweRuntime } from './wasm/wasmSweRuntime';

/**
 * Bit-exact WebAssembly SWE backend (Session 25). Shares the full tiled orchestration of `CpuTsBackend`
 * (tile rebuild, boundary fluxes, mass ledger, Kahan carry) and swaps only the five O(N) kernels for
 * WebAssembly ports that reproduce the TypeScript rounding sequence exactly. Requires the arena to be
 * allocated through `runtime.allocator`; any foreign view transparently uses the TypeScript kernels.
 */
export class WasmSweBackend extends TiledSweBackend {
  private readonly runtime: WasmSweRuntime;

  constructor(runtime: WasmSweRuntime, options: CpuTsBackendOptions = {}) {
    super('wasm', runtime.kernels, options);
    this.runtime = runtime;
  }

  /** True when the arena's SWE fields live in this backend's WebAssembly memory (zero-copy fast path). */
  isAccelerating(arena: SimStateArena): boolean {
    return this.runtime.kernels.owns(arena);
  }
}
