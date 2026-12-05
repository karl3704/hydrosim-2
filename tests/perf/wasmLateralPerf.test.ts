import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { SimEngine } from '../../src/core/engine/simEngine';
import { createWasmSweRuntime } from '../../src/core/engine/wasm/wasmSweRuntime';
import { WasmSweBackend } from '../../src/core/engine/wasmSweBackend';
import { type SimStateArena } from '../../src/core/state/arena';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { buildPi5ValleyScenario } from '../../src/presets/scenarios/pi5Valley';

/**
 * Session 27.1 — the hard yardstick: lateral Darcy flow in WebAssembly is kept only because it makes the coupled
 * 1024² step at least 10 % faster, bit-identical. Baseline = the Session 27 configuration (`'swe+canopy'` memory,
 * lateral flow in TypeScript); variant = `'swe+canopy+soil'`. Both engines run the same wet valley in lock-step
 * and their steps are interleaved one by one (alternating order), so clock or thermal drift hits both equally.
 * Measured on the Snapdragon X reference laptop (plugged in): ×1.19–1.27 at 1024² (e.g. 46.3 → 36.6 ms per step);
 * the lateral slow flush alone ×2.7. The percolation split (WASM gather → JS Math.pow → WASM finish) reached
 * only ×1.01–1.03 and was removed (see docs/physics.md).
 */

const MIN_COUPLED_SPEEDUP_1024 = 1.1; // the session's acceptance bar — never lower it to get green

/** Lets the Vitest worker process its RPC messages during this long test (timing is per step, unaffected). */
const breathe = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0); });

function sameBits(a: SimStateArena, b: SimStateArena): boolean {
  for (const f of ['h', 'qx', 'qy', 'layerTheta'] as const) for (let i = 0; i < a.cellCount; i++) if (!Object.is(a[f][i], b[f][i])) return false;
  return true;
}

describe('Session 27.1 — WebAssembly lateral flow speed', () => {
  it('makes the coupled 1024² step ≥ 10 % faster and stays bit-identical', async () => {
    const n = 1024;
    const scenario = buildPi5ValleyScenario({ nx: n, ny: n, dx: 2 });
    const mk = (soil: boolean) => {
      const rt = createWasmSweRuntime(scenario.grid, { soil })!;
      const engine = new SimEngine({
        arena: hydrateScenarioToArena(scenario, { allocator: rt.allocator }).arena,
        boundaries: scenario.boundaries, gauges: scenario.gauges, hyetograph: scenario.hyetograph, season: scenario.season,
        backend: new WasmSweBackend(rt), syncVegetationOnInit: false,
      });
      return { tier: rt.tier, engine };
    };
    const base = mk(false); await breathe(); const fast = mk(true); await breathe();
    expect(base.tier).toBe('swe+canopy'); expect(fast.tier).toBe('swe+canopy+soil');
    const timed = (e: SimEngine): number => { const t = performance.now(); e.step(0.5, { reconcileMassBalance: false }); return performance.now() - t; };
    for (let i = 0; i < 12; i++) { timed(base.engine); timed(fast.engine); } // warm-up incl. tier-up of both
    let tBase = 0; let tFast = 0;
    const steps = 160; // 80 s of simulated time = 4 lateral (20 s) flushes + 40 percolation flushes
    for (let i = 0; i < steps; i++) {
      if (i % 2 === 0) { tBase += timed(base.engine); tFast += timed(fast.engine); } else { tFast += timed(fast.engine); tBase += timed(base.engine); }
      if (i % 16 === 15) await breathe();
    }
    expect(sameBits(base.engine.arena, fast.engine.arena)).toBe(true);
    const speedup = tBase / tFast;
    console.warn(
      `[Session 27.1 lateral speed] coupled ${n}²: lateral in TS ${(tBase / steps).toFixed(1)} ms | in WASM ${(tFast / steps).toFixed(1)} ms | ×${speedup.toFixed(3)}`,
    );
    expect(speedup).toBeGreaterThanOrEqual(MIN_COUPLED_SPEEDUP_1024);
  }, 600_000);
});
