import { type ComputeBackend } from '../core/engine/computeBackend';
import { createWasmSweRuntime, getWasmSweUnsupportedReason } from '../core/engine/wasm/wasmSweRuntime';
import { WasmSweBackend } from '../core/engine/wasmSweBackend';
import { type ArenaFieldAllocator, type GridConfig } from '../core/state/arena';
import { CpuTsBackend } from '../core/swe/stepSwe';

/** 'auto' = bit-exact WebAssembly kernels when available; 'cpu-ts' = force the TypeScript reference. */
export type ComputeBackendPreference = 'auto' | 'cpu-ts';

export interface ComputeEngineInfo {
  readonly id: 'wasm' | 'cpu-ts';
  readonly preference: ComputeBackendPreference;
  /** Why WebAssembly was not used although preferred (unsupported engine, allocation failure). */
  readonly fallbackReason?: string;
}

export interface ComputeBackendSelection {
  /** Pass to hydrateScenarioToArena so the SWE fields live in the backend's memory (undefined = heap). */
  readonly allocator?: ArenaFieldAllocator;
  readonly backend: ComputeBackend;
  readonly info: ComputeEngineInfo;
}

export function isComputeBackendPreference(value: unknown): value is ComputeBackendPreference {
  return value === 'auto' || value === 'cpu-ts';
}

/** Chooses the SWE backend for one scenario load. Results are bit-identical either way; only speed differs. */
export function selectComputeBackend(grid: GridConfig, preference: ComputeBackendPreference): ComputeBackendSelection {
  if (preference === 'cpu-ts') {
    return { backend: new CpuTsBackend(), info: { id: 'cpu-ts', preference } };
  }
  try {
    const runtime = createWasmSweRuntime(grid);
    if (runtime) {
      return { allocator: runtime.allocator, backend: new WasmSweBackend(runtime), info: { id: 'wasm', preference } };
    }
    const reason = getWasmSweUnsupportedReason() ?? 'WebAssembly unavailable';
    return { backend: new CpuTsBackend(), info: { id: 'cpu-ts', preference, fallbackReason: reason } };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { backend: new CpuTsBackend(), info: { id: 'cpu-ts', preference, fallbackReason: reason } };
  }
}
