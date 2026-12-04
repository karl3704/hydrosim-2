import { describe, expect, it } from 'vitest';
import { type ComputeBackend } from '../../src/core/engine/computeBackend';
import { SimEngine } from '../../src/core/engine/simEngine';
import {
  buildSweWasmBytes, createWasmSweRuntime, getWasmSweUnsupportedReason, isWasmSweSupported, type WasmSweRuntime,
} from '../../src/core/engine/wasm/wasmSweRuntime';
import { WasmSweBackend } from '../../src/core/engine/wasmSweBackend';
import { computeThroughputMassError, createMassBalanceLedger, reconcileArenaMassBalance, computeArenaStorage } from '../../src/core/hydro/massBalance';
import { cellIndex, createGridConfig, createSimStateArena, type SimStateArena } from '../../src/core/state/arena';
import { CpuTsBackend } from '../../src/core/swe/stepSwe';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { type ScenarioFileV1 } from '../../src/io/scenarioTypes';
import { PRESET_IDS, createPresetScenario } from '../../src/presets/presetRegistry';

/**
 * Session 25 — the WebAssembly SWE backend must reproduce CpuTsBackend BIT FOR BIT
 * (strictly stronger than the mandatory < 1e-6 parity): every Float32 of h/qx/qy/theta,
 * the activeTiles mask and every Float64 mass-ledger total must be identical.
 */

const FIELDS = ['h', 'qx', 'qy', 'layerTheta', 'canopyStorage', 'snowSwe', 'activeTiles'] as const;

function countBitDiffs(a: SimStateArena, b: SimStateArena): number {
  let diffs = 0;
  for (const f of FIELDS) {
    const x = a[f]; const y = b[f];
    for (let i = 0; i < x.length; i++) if (!Object.is(x[i], y[i])) diffs++;
  }
  return diffs;
}

function makeEngine(scenario: ScenarioFileV1, arena: SimStateArena, backend: ComputeBackend): SimEngine {
  const snowRef = scenario.v2Data?.snowRefElevationM;
  return new SimEngine({
    arena, boundaries: scenario.boundaries, gauges: scenario.gauges, hyetograph: scenario.hyetograph,
    season: scenario.season, buildings: scenario.v2Data?.buildings ?? [],
    ...(snowRef !== undefined ? { snowParams: { refElevationM: snowRef } } : {}),
    backend, syncVegetationOnInit: false,
  });
}

function runPair(scenario: ScenarioFileV1, simSec: number, dtMax: number) {
  const runtime = createWasmSweRuntime(scenario.grid)!;
  const cpuArena = hydrateScenarioToArena(scenario).arena;
  const wasmArena = hydrateScenarioToArena(scenario, { allocator: runtime.allocator }).arena;
  const backend = new WasmSweBackend(runtime);
  const cpu = makeEngine(scenario, cpuArena, new CpuTsBackend());
  const wasm = makeEngine(scenario, wasmArena, backend);
  expect(backend.isAccelerating(wasmArena)).toBe(true);
  let steps = 0; let firstDiffStep = -1;
  while (cpu.getSimTimeSec() < simSec) {
    const rc = cpu.step(dtMax, { reconcileMassBalance: steps % 25 === 0 });
    const rw = wasm.step(dtMax, { reconcileMassBalance: steps % 25 === 0 });
    expect(Object.is(rc.dtUsedSec, rw.dtUsedSec)).toBe(true);
    expect(Object.is(rc.maxVel, rw.maxVel)).toBe(true);
    if (firstDiffStep < 0 && steps % 10 === 0 && countBitDiffs(cpuArena, wasmArena) > 0) firstDiffStep = steps;
    steps++;
  }
  return { cpu, wasm, cpuArena, wasmArena, steps, firstDiffStep, runtime };
}

describe('Session 25 — bit-exact WebAssembly SWE backend', () => {
  it('compiles a small valid module in Node and exposes a bit-exact fdlibm cbrt', () => {
    expect(getWasmSweUnsupportedReason()).toBeNull();
    expect(isWasmSweSupported()).toBe(true);
    const bytes = buildSweWasmBytes();
    expect(WebAssembly.validate(bytes as BufferSource)).toBe(true);
    expect(bytes.length).toBeLessThan(16_384);
    const rt = createWasmSweRuntime(createGridConfig({ nx: 16, ny: 16, dx: 1 }))!;
    const specials = [0, -0, 1, 8, 27, 1e-4, 1e-300, 5e-324, -8, 1e300, Infinity, -Infinity];
    for (const x of specials) expect(Object.is(rt.cbrt(x), Math.cbrt(x))).toBe(true);
    expect(Number.isNaN(rt.cbrt(NaN))).toBe(true);
    let seed = 12345;
    const rnd = (): number => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
    for (let i = 0; i < 200_000; i++) {
      const x = Math.exp((rnd() - 0.5) * 80);
      if (!Object.is(rt.cbrt(x), Math.cbrt(x))) throw new Error(`cbrt mismatch at ${x}`);
    }
  });

  it.each(PRESET_IDS.map((id) => [id]))('preset %s: coupled run is bit-identical to CpuTsBackend', (id) => {
    const scenario = createPresetScenario(id, { nx: 48, ny: 48, dx: 5 });
    const { cpu, wasm, cpuArena, wasmArena, steps, firstDiffStep } = runPair(scenario, 600, 2);
    expect(steps).toBeGreaterThan(20);
    expect(firstDiffStep).toBe(-1);
    expect(countBitDiffs(cpuArena, wasmArena)).toBe(0);
    const lc = cpu.getHydroDiagnostics().massBalance; const lw = wasm.getHydroDiagnostics().massBalance;
    expect(lw.cumOutflowM3).toBe(lc.cumOutflowM3);
    expect(lw.cumInflowM3).toBe(lc.cumInflowM3);
    expect(lw.cumRainM3).toBe(lc.cumRainM3);
    expect(computeThroughputMassError(lw)).toBeLessThan(1e-6);
    expect(computeThroughputMassError(lw)).toBe(computeThroughputMassError(lc));
  }, 60_000);

  it('Ritter dam break overtopping a sub-grid weir into a free outfall stays bit-identical', () => {
    const cfg = createGridConfig({ nx: 128, ny: 16, dx: 1 });
    const runtime = createWasmSweRuntime(cfg) as WasmSweRuntime;
    const setup = (arena: SimStateArena): void => {
      arena.manningN.fill(0.02);
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 64; x++) arena.h[cellIndex(128, x, y)] = 1.0 + 0.01 * y;
        arena.barrierX[y * 129 + 90] = 0.15; // low weir that the front must overtop
      }
    };
    const a = createSimStateArena(cfg); setup(a);
    const b = createSimStateArena(cfg, runtime.allocator); setup(b);
    const la = createMassBalanceLedger(computeArenaStorage(a).totalM3);
    const lb = createMassBalanceLedger(computeArenaStorage(b).totalM3);
    const opts = { forceAllTiles: false };
    const ca = new CpuTsBackend({ ...opts, ledger: la }); ca.init(a, [{ side: 'E', rangeStart: 0, rangeEnd: 15, type: 'free_outfall' }]);
    const cb = new WasmSweBackend(runtime, { ...opts, ledger: lb }); cb.init(b, [{ side: 'E', rangeStart: 0, rangeEnd: 15, type: 'free_outfall' }]);
    while (ca.getSimTimeSec() < 30) {
      const ra = ca.stepSwe(a, 0.2); const rb = cb.stepSwe(b, 0.2);
      expect(Object.is(ra.dtUsed, rb.dtUsed)).toBe(true);
    }
    expect(countBitDiffs(a, b)).toBe(0);
    reconcileArenaMassBalance(la, a); reconcileArenaMassBalance(lb, b);
    expect(lb.cumOutflowM3).toBeGreaterThan(0);
    expect(lb.relativeError).toBe(la.relativeError);
    expect(lb.relativeError).toBeLessThan(1e-6);
  });

  it('inflow hydrograph boundary + lake-at-rest island basin (C-property) stays bit-identical', () => {
    const cfg = createGridConfig({ nx: 64, ny: 48, dx: 2 });
    const runtime = createWasmSweRuntime(cfg)!;
    const setup = (arena: SimStateArena): void => {
      arena.manningN.fill(0.05);
      for (let y = 0; y < 48; y++) {
        for (let x = 0; x < 64; x++) {
          const i = cellIndex(64, x, y);
          arena.z[i] = 0.002 * (64 - x) + 0.3 * Math.exp(-((x - 40) ** 2 + (y - 24) ** 2) / 30);
          if (x > 32 && arena.z[i]! < 0.25) arena.h[i] = 0.25 - arena.z[i]!; // quiescent lake around an island
        }
      }
    };
    const bcs = [
      { side: 'W' as const, rangeStart: 10, rangeEnd: 30, type: 'inflow' as const, series: [{ tSec: 0, value: 0 }, { tSec: 60, value: 4 }, { tSec: 240, value: 0.5 }] },
      { side: 'E' as const, rangeStart: 0, rangeEnd: 47, type: 'open' as const },
    ];
    const a = createSimStateArena(cfg); setup(a);
    const b = createSimStateArena(cfg, runtime.allocator); setup(b);
    const la = createMassBalanceLedger(computeArenaStorage(a).totalM3);
    const lb = createMassBalanceLedger(computeArenaStorage(b).totalM3);
    const ca = new CpuTsBackend({ ledger: la }); ca.init(a, bcs);
    const cb = new WasmSweBackend(runtime, { ledger: lb }); cb.init(b, bcs);
    while (ca.getSimTimeSec() < 300) {
      const ra = ca.stepSwe(a, 1); const rb = cb.stepSwe(b, 1);
      expect(Object.is(ra.dtUsed, rb.dtUsed)).toBe(true);
      expect(Object.is(ra.maxVel, rb.maxVel)).toBe(true);
    }
    expect(countBitDiffs(a, b)).toBe(0);
    reconcileArenaMassBalance(la, a); reconcileArenaMassBalance(lb, b);
    expect(lb.cumInflowM3).toBeGreaterThan(0);
    expect(lb.cumInflowM3).toBe(la.cumInflowM3);
    expect(lb.cumOutflowM3).toBe(la.cumOutflowM3);
    expect(lb.relativeError).toBeLessThan(1e-6);
  });

  it('falls back to the TypeScript kernels (still identical) when the arena is not in WebAssembly memory', () => {
    const scenario = createPresetScenario('pi5-valley-256', { nx: 32, ny: 32, dx: 8 });
    const runtime = createWasmSweRuntime(scenario.grid)!;
    const foreign = hydrateScenarioToArena(scenario).arena;
    const ref = hydrateScenarioToArena(scenario).arena;
    const backend = new WasmSweBackend(runtime);
    expect(backend.isAccelerating(foreign)).toBe(false);
    const e1 = makeEngine(scenario, foreign, backend);
    const e2 = makeEngine(scenario, ref, new CpuTsBackend());
    for (let i = 0; i < 60; i++) { e1.step(2); e2.step(2); }
    expect(countBitDiffs(foreign, ref)).toBe(0);
  });

  it('refuses to over-allocate: the bump allocator throws when the WebAssembly memory is exhausted', () => {
    const cfg = createGridConfig({ nx: 16, ny: 16, dx: 1 });
    const runtime = createWasmSweRuntime(cfg)!;
    expect(() => runtime.allocator.float32(runtime.memoryBytes)).toThrow(RangeError);
  });
});
