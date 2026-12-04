import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { type ComputeBackend } from '../../src/core/engine/computeBackend';
import { SimEngine } from '../../src/core/engine/simEngine';
import { createWasmSweRuntime } from '../../src/core/engine/wasm/wasmSweRuntime';
import { WasmSweBackend } from '../../src/core/engine/wasmSweBackend';
import { compileBoundaries } from '../../src/core/hydro/boundaries';
import { type SimStateArena } from '../../src/core/state/arena';
import { CpuTsBackend, JS_SWE_KERNELS, stepSwe, type SweKernels } from '../../src/core/swe/stepSwe';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { buildPi5ValleyScenario } from '../../src/presets/scenarios/pi5Valley';

/**
 * Session 25 — WebAssembly vs TypeScript SWE speed at 256², 512² and 1024².
 * JS and WASM batches are interleaved and the median batch is reported, so laptop clock/thermal
 * drift hits both backends equally. Prints the table measured here.
 */

const MIN_WET_SWE_SPEEDUP_256 = 1.5; // measured ~4x on the Snapdragon X reference laptop

const median = (v: number[]): number => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)]!;

function wetArenaPair(n: number, dx: number) {
  const scenario = buildPi5ValleyScenario({ nx: n, ny: n, dx });
  const runtime = createWasmSweRuntime(scenario.grid)!;
  const js = hydrateScenarioToArena(scenario).arena;
  const wasm = hydrateScenarioToArena(scenario, { allocator: runtime.allocator }).arena;
  for (const a of [js, wasm]) for (let i = 0; i < a.cellCount; i++) a.h[i] = a.h[i]! + 0.05; // every tile active
  return { scenario, runtime, js, wasm };
}

function sameBits(a: SimStateArena, b: SimStateArena): boolean {
  for (const f of ['h', 'qx', 'qy'] as const) for (let i = 0; i < a.cellCount; i++) if (!Object.is(a[f][i], b[f][i])) return false;
  return true;
}

function measureWetSwe(n: number, dx: number, batches: number, stepsPerBatch: number) {
  const { scenario, runtime, js, wasm } = wetArenaPair(n, dx);
  const cb = compileBoundaries(js.config, scenario.boundaries);
  const run = (arena: SimStateArena, kernels: SweKernels): number => {
    const t = performance.now();
    for (let i = 0; i < stepsPerBatch; i++) stepSwe(arena, cb, 0.5, { kernels });
    return (performance.now() - t) / stepsPerBatch;
  };
  run(js, JS_SWE_KERNELS); run(wasm, runtime.kernels); // warm-up keeps both arenas in lock-step
  const tJs: number[] = []; const tWasm: number[] = [];
  for (let b = 0; b < batches; b++) { tJs.push(run(js, JS_SWE_KERNELS)); tWasm.push(run(wasm, runtime.kernels)); }
  return { jsMs: median(tJs), wasmMs: median(tWasm), identical: sameBits(js, wasm) };
}

function measureCoupled(n: number, dx: number, batches: number, stepsPerBatch: number) {
  const scenario = buildPi5ValleyScenario({ nx: n, ny: n, dx });
  const runtime = createWasmSweRuntime(scenario.grid)!;
  const mk = (arena: SimStateArena, backend: ComputeBackend): SimEngine => new SimEngine({
    arena, boundaries: scenario.boundaries, gauges: scenario.gauges, hyetograph: scenario.hyetograph,
    season: scenario.season, backend, syncVegetationOnInit: false,
  });
  const js = mk(hydrateScenarioToArena(scenario).arena, new CpuTsBackend());
  const wasm = mk(hydrateScenarioToArena(scenario, { allocator: runtime.allocator }).arena, new WasmSweBackend(runtime));
  const run = (e: SimEngine) => {
    let sim = 0; const t = performance.now();
    for (let i = 0; i < stepsPerBatch; i++) sim += e.step(0.5, { reconcileMassBalance: false }).dtUsedSec;
    const ms = performance.now() - t;
    return { msPerStep: ms / stepsPerBatch, rtf: sim / (ms / 1000) };
  };
  run(js); run(wasm);
  const rJs: number[] = []; const rWasm: number[] = []; const mJs: number[] = []; const mWasm: number[] = [];
  for (let b = 0; b < batches; b++) {
    const a = run(js); const w = run(wasm);
    mJs.push(a.msPerStep); rJs.push(a.rtf); mWasm.push(w.msPerStep); rWasm.push(w.rtf);
  }
  return {
    jsMs: median(mJs), wasmMs: median(mWasm), jsRtf: median(rJs), wasmRtf: median(rWasm),
    identical: sameBits(js.arena, wasm.arena),
  };
}

describe('Session 25 — WebAssembly SWE backend speed (256² / 512² / 1024²)', () => {
  it('is faster than the TypeScript kernels on wet SWE steps and stays bit-identical', () => {
    const rows: string[] = [];
    const cases = [[256, 2, 7, 6], [512, 2, 5, 3], [1024, 1, 3, 2]] as const;
    let speedup256 = 0;
    for (const [n, dx, batches, steps] of cases) {
      const r = measureWetSwe(n, dx, batches, steps);
      expect(r.identical).toBe(true);
      if (n === 256) speedup256 = r.jsMs / r.wasmMs;
      rows.push(`wet SWE ${n}²: TS ${r.jsMs.toFixed(1)} ms | WASM ${r.wasmMs.toFixed(1)} ms | ×${(r.jsMs / r.wasmMs).toFixed(2)}`);
    }
    for (const [n, dx, batches, steps] of [[256, 2, 7, 20], [512, 2, 5, 10], [1024, 1, 3, 4]] as const) {
      const r = measureCoupled(n, dx, batches, steps);
      expect(r.identical).toBe(true);
      rows.push(`coupled ${n}² (dx ${dx} m): TS ${r.jsMs.toFixed(1)} ms ~${r.jsRtf.toFixed(1)}× | WASM ${r.wasmMs.toFixed(1)} ms ~${r.wasmRtf.toFixed(1)}× | ×${(r.jsMs / r.wasmMs).toFixed(2)}`);
    }
    console.warn(`[Session 25 backend speed]\n${rows.join('\n')}`);
    expect(speedup256).toBeGreaterThan(MIN_WET_SWE_SPEEDUP_256);
  }, 300_000);
});
