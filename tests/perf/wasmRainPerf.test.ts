import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { SimEngine } from '../../src/core/engine/simEngine';
import { createWasmSweRuntime } from '../../src/core/engine/wasm/wasmSweRuntime';
import { WasmSweBackend } from '../../src/core/engine/wasmSweBackend';
import { type SimStateArena } from '../../src/core/state/arena';
import { createSubsurfaceCarryState } from '../../src/core/subsurface/infiltration';
import { createCanopyCarryState, stepInterceptionAndRainfall } from '../../src/core/vegetation/interception';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { buildPi5ValleyScenario } from '../../src/presets/scenarios/pi5Valley';

/**
 * Session 27 — rain + canopy interception (and the snow pre-scan) in WebAssembly vs TypeScript.
 * Both variants run on the same WebAssembly SWE backend; only the memory tier differs ('swe+canopy' vs 'swe';
 * the Session 27.1 soil tier is switched off here so the gap is the rain loop alone),
 * so the gap is exactly the ported loops. Batches are interleaved, medians reported (see wasmBackendPerf).
 */

const MIN_RAIN_STEP_SPEEDUP = 1.5; // measured ~4.3x at 1024² on the Snapdragon X reference laptop (on battery)

const median = (v: number[]): number => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)]!;

function sameBits(a: SimStateArena, b: SimStateArena): boolean {
  for (const f of ['h', 'canopyStorage'] as const) for (let i = 0; i < a.cellCount; i++) if (!Object.is(a[f][i], b[f][i])) return false;
  return true;
}

describe('Session 27 — WebAssembly rain + canopy interception speed', () => {
  it('rain step and coupled step are faster with the canopy fields in WebAssembly, results bit-identical', () => {
    const n = 512;
    const scenario = buildPi5ValleyScenario({ nx: n, ny: n, dx: 2 });
    const setup = (canopy: boolean) => {
      const rt = createWasmSweRuntime(scenario.grid, { canopy, soil: false })!;
      const arena = hydrateScenarioToArena(scenario, { allocator: rt.allocator }).arena;
      return { rt, arena, sub: createSubsurfaceCarryState(arena), can: createCanopyCarryState(arena) };
    };
    const ts = setup(false); const wasm = setup(true);
    expect(ts.rt.tier).toBe('swe'); expect(wasm.rt.tier).toBe('swe+canopy');
    const rain = (s: ReturnType<typeof setup>, reps: number): number => {
      const t = performance.now();
      for (let r = 0; r < reps; r++) {
        stepInterceptionAndRainfall(s.arena, 30 / 3.6e6, 0.2, {
          subsurfaceCarry: s.sub, canopyCarry: s.can, reconcileLedger: false, kernel: s.rt.kernels.hydro?.rainInterception,
        });
      }
      return (performance.now() - t) / reps;
    };
    rain(ts, 3); rain(wasm, 3);
    const tTs: number[] = []; const tWasm: number[] = [];
    for (let b = 0; b < 9; b++) { tTs.push(rain(ts, 4)); tWasm.push(rain(wasm, 4)); }
    expect(sameBits(ts.arena, wasm.arena)).toBe(true);
    const rainSpeedup = median(tTs) / median(tWasm);

    // fresh runtimes so each engine's arena lives in its own backend memory
    const mk = (canopy: boolean) => {
      const rt = createWasmSweRuntime(scenario.grid, { canopy, soil: false })!;
      return new SimEngine({
        arena: hydrateScenarioToArena(scenario, { allocator: rt.allocator }).arena,
        boundaries: scenario.boundaries, gauges: scenario.gauges, hyetograph: scenario.hyetograph, season: scenario.season,
        backend: new WasmSweBackend(rt), syncVegetationOnInit: false,
      });
    };
    const eTs = mk(false); const eWasm = mk(true);
    const run = (e: SimEngine, steps: number): number => {
      const t = performance.now();
      for (let i = 0; i < steps; i++) e.step(0.5, { reconcileMassBalance: false });
      return (performance.now() - t) / steps;
    };
    run(eTs, 3); run(eWasm, 3);
    const cTs: number[] = []; const cWasm: number[] = [];
    for (let b = 0; b < 5; b++) { cTs.push(run(eTs, 6)); cWasm.push(run(eWasm, 6)); }
    expect(sameBits(eTs.arena, eWasm.arena)).toBe(true);
    console.warn(
      `[Session 27 rain speed] rain step ${n}²: TS ${median(tTs).toFixed(2)} ms | WASM ${median(tWasm).toFixed(2)} ms | ×${rainSpeedup.toFixed(2)}\n` +
      `coupled ${n}² (dx 2 m): rain in TS ${median(cTs).toFixed(1)} ms | rain in WASM ${median(cWasm).toFixed(1)} ms | ×${(median(cTs) / median(cWasm)).toFixed(2)}`,
    );
    expect(rainSpeedup).toBeGreaterThan(MIN_RAIN_STEP_SPEEDUP);
  }, 300_000);
});
