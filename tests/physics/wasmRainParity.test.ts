import { describe, expect, it } from 'vitest';
import { type ComputeBackend } from '../../src/core/engine/computeBackend';
import { type HydroKernels } from '../../src/core/engine/hydroKernels';
import { SimEngine } from '../../src/core/engine/simEngine';
import { createWasmSweRuntime, estimateWasmSweBytes } from '../../src/core/engine/wasm/wasmSweRuntime';
import { WasmSweBackend } from '../../src/core/engine/wasmSweBackend';
import { computeThroughputMassError } from '../../src/core/hydro/massBalance';
import { createGridConfig, createSimStateArena, type SimStateArena } from '../../src/core/state/arena';
import { installDomainMask } from '../../src/core/state/domainMask';
import { CpuTsBackend } from '../../src/core/swe/stepSwe';
import { snowPresenceJs } from '../../src/core/v2/snowPresence';
import {
  rainInterceptionCarryJs, type RainInterceptionKernel, type RainKernelSums,
} from '../../src/core/vegetation/rainKernel';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { type ScenarioFileV1 } from '../../src/io/scenarioTypes';
import { createPresetScenario } from '../../src/presets/presetRegistry';

/**
 * Session 27 — rain + canopy interception in WebAssembly must reproduce the TypeScript carry loop BIT FOR BIT:
 * every stored Float32 (canopy, depth and both carry pairs) and every Float64 sum, including awkward inputs
 * (LAI 0 / negative / NaN, vegetation ids beyond the table, carries that no longer match, subnormal rain,
 * a map shape) — and the coupled engine must actually take the WebAssembly path.
 */

const N = 64;
const newSums = (): RainKernelSums => ({ totalRainDepth: 0, interceptedDepth: 0, throughfallDepth: 0, wettedCellCount: 0 });

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

interface Carry { sPrev: Float32Array; sBuf: Float32Array; hPrev: Float32Array; hBuf: Float32Array }

function seedState(arena: SimStateArena, c: Carry, seed: number): void {
  const r = lcg(seed);
  for (let i = 0; i < arena.cellCount; i++) {
    const u = r();
    arena.lai[i] = u < 0.25 ? 0 : u < 0.27 ? -1 : u < 0.28 ? Number.NaN : 6 * r();
    arena.vegType[i] = Math.floor(r() * 11); // ids 8..10 lie beyond the table → fallback entry 0
    arena.canopyStorage[i] = r() < 0.3 ? 0 : 0.004 * r();
    c.sPrev[i] = r() < 0.7 ? arena.canopyStorage[i]! : 0.001 * r();
    c.sBuf[i] = (r() - 0.5) * 1e-9;
    arena.h[i] = r() < 0.4 ? 0 : 0.2 * r() * r();
    c.hPrev[i] = r() < 0.7 ? arena.h[i]! : 0.01 * r();
    c.hBuf[i] = (r() - 0.5) * 1e-9;
  }
}

function sameBits(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
  return true;
}

describe('Session 27 — bit-exact WebAssembly rain + canopy interception', () => {
  it('matches the TypeScript carry loop on randomized states, with and without a map shape', () => {
    const cfg = createGridConfig({ nx: N, ny: N, dx: 2 });
    const runtime = createWasmSweRuntime(cfg)!;
    expect(runtime.tier).toBe('swe+canopy+soil'); // Session 27.1 default; the rain kernel is part of every canopy tier
    const kernel = runtime.kernels.hydro?.rainInterception as RainInterceptionKernel;
    expect(kernel).toBeTypeOf('function');
    const w = createSimStateArena(cfg, runtime.allocator);
    const j = createSimStateArena(cfg);
    const wc: Carry = { sPrev: runtime.allocator.float32(N * N), sBuf: runtime.allocator.float32(N * N), hPrev: runtime.allocator.float32(N * N), hBuf: runtime.allocator.float32(N * N) };
    const jc: Carry = { sPrev: new Float32Array(N * N), sBuf: new Float32Array(N * N), hPrev: new Float32Array(N * N), hBuf: new Float32Array(N * N) };
    const depths = [1e-7, 2.5e-5, 1e-3, 0.05, 3e-310];
    let calls = 0;
    for (const masked of [false, true]) {
      if (masked) {
        const mask = new Uint8Array(N * N);
        for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) mask[y * N + x] = (x - 30) ** 2 + (y - 34) ** 2 < 26 ** 2 ? 1 : 0;
        installDomainMask(w, mask, 'wall'); installDomainMask(j, mask, 'wall');
      }
      for (let seed = 1; seed <= 4; seed++) {
        seedState(w, wc, seed); seedState(j, jc, seed);
        for (let rep = 0; rep < 12; rep++) {
          const depth = depths[rep % depths.length]!;
          const sw = newSums(); const sj = newSums();
          expect(kernel(w, depth, wc.sPrev, wc.sBuf, wc.hPrev, wc.hBuf, sw)).toBe(true);
          rainInterceptionCarryJs(j, depth, jc.sPrev, jc.sBuf, jc.hPrev, jc.hBuf, sj);
          calls++;
          expect(Object.is(sw.totalRainDepth, sj.totalRainDepth)).toBe(true);
          expect(Object.is(sw.interceptedDepth, sj.interceptedDepth)).toBe(true);
          expect(Object.is(sw.throughfallDepth, sj.throughfallDepth)).toBe(true);
          expect(sw.wettedCellCount).toBe(sj.wettedCellCount);
          for (const [a, b] of [[w.canopyStorage, j.canopyStorage], [w.h, j.h], [wc.sPrev, jc.sPrev], [wc.sBuf, jc.sBuf], [wc.hPrev, jc.hPrev], [wc.hBuf, jc.hBuf]] as const) {
            expect(sameBits(a, b)).toBe(true);
          }
        }
      }
    }
    expect(calls).toBe(96);
  });

  it('declines foreign arrays without touching them, and SWE-only memory has no rain kernel', () => {
    const cfg = createGridConfig({ nx: 32, ny: 32, dx: 1 });
    const runtime = createWasmSweRuntime(cfg)!;
    const heap = createSimStateArena(cfg);
    heap.lai.fill(2); heap.h.fill(0.1);
    const c = new Float32Array(32 * 32);
    expect(runtime.kernels.hydro!.rainInterception!(heap, 0.01, c, c, c, c, newSums())).toBe(false);
    expect(runtime.kernels.hydro!.snowPresence!(heap, null, null)).toBeNull();
    expect(heap.h[5]).toBe(Math.fround(0.1));
    const sweOnly = createWasmSweRuntime(cfg, { canopy: false })!;
    expect(sweOnly.tier).toBe('swe');
    expect(sweOnly.kernels.hydro).toBeUndefined();
    expect(sweOnly.allocator.placesCanopyFields).toBe(false);
    expect(estimateWasmSweBytes(cfg, 'swe+canopy') - estimateWasmSweBytes(cfg, 'swe')).toBeGreaterThanOrEqual(30 * 32 * 32);
  });

  it('snow pre-scan matches the TypeScript scan on randomized snow, carries and elevations', () => {
    const cfg = createGridConfig({ nx: N, ny: N, dx: 2 });
    const runtime = createWasmSweRuntime(cfg)!;
    const scan = runtime.kernels.hydro!.snowPresence!;
    const w = createSimStateArena(cfg, runtime.allocator);
    const carry = runtime.allocator.float32(N * N);
    let hits = 0; let cases = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const r = lcg(seed);
      const share = [0, 0.0003, 0.02][seed % 3]!;
      for (let i = 0; i < w.cellCount; i++) {
        w.snowSwe[i] = r() < share ? 0.01 * r() : r() < 0.01 ? -0 : 0;
        carry[i] = r() < share ? (r() - 0.3) * 1e-9 : 0;
        w.z[i] = 100 + 900 * r();
      }
      for (const coldZ of [null, 2000, 999.5, 100, -Infinity, Number.NaN]) {
        for (const c of [null, carry]) {
          const got = scan(w, c, coldZ); const want = snowPresenceJs(w, c, coldZ);
          expect(got).toBe(want); cases++; if (want) hits++;
        }
      }
    }
    expect(cases).toBe(720);
    expect(hits).toBeGreaterThan(100); expect(hits).toBeLessThan(cases);
  });

  function coupledPair(scenario: ScenarioFileV1, canopy: boolean) {
    const runtime = createWasmSweRuntime(scenario.grid, { canopy })!;
    const backend = new WasmSweBackend(runtime);
    const inner = backend.getHydroKernels();
    let wasmRainCalls = 0;
    const rain = inner?.rainInterception;
    if (inner && rain) {
      const counted: HydroKernels = { ...inner, rainInterception: (...args) => { const ok = rain(...args); if (ok) wasmRainCalls++; return ok; } };
      backend.getHydroKernels = () => counted;
    }
    const mk = (arena: SimStateArena, b: ComputeBackend) => new SimEngine({
      arena, boundaries: scenario.boundaries, gauges: scenario.gauges, hyetograph: scenario.hyetograph,
      season: scenario.season, backend: b, syncVegetationOnInit: false,
    });
    const cpu = mk(hydrateScenarioToArena(scenario).arena, new CpuTsBackend());
    const wasm = mk(hydrateScenarioToArena(scenario, { allocator: runtime.allocator }).arena, backend);
    let steps = 0;
    while (cpu.getSimTimeSec() < 900) {
      const a = cpu.step(2, { reconcileMassBalance: steps % 25 === 0 });
      const b = wasm.step(2, { reconcileMassBalance: steps % 25 === 0 });
      expect(Object.is(a.dtUsedSec, b.dtUsedSec)).toBe(true);
      steps++;
    }
    return { cpu, wasm, steps, wasmRainCalls: () => wasmRainCalls };
  }

  it.each([[true], [false]])('coupled forested valley (canopy memory %s) stays bit-identical to CpuTsBackend', (canopy) => {
    const scenario = createPresetScenario('pi5-valley-256', { nx: 64, ny: 64, dx: 4 });
    const { cpu, wasm, steps, wasmRainCalls } = coupledPair(scenario, canopy);
    expect(steps).toBeGreaterThan(50);
    if (canopy) expect(wasmRainCalls()).toBeGreaterThan(steps / 2); else expect(wasmRainCalls()).toBe(0);
    for (const f of ['h', 'qx', 'qy', 'canopyStorage', 'layerTheta', 'activeTiles'] as const) {
      expect(sameBits(cpu.arena[f], wasm.arena[f])).toBe(true);
    }
    let canopyWater = 0;
    for (let i = 0; i < wasm.arena.cellCount; i++) canopyWater += wasm.arena.canopyStorage[i]!;
    expect(canopyWater).toBeGreaterThan(0); // the forest really intercepted rain
    const lc = cpu.getHydroDiagnostics().massBalance; const lw = wasm.getHydroDiagnostics().massBalance;
    expect(lw.cumRainM3).toBe(lc.cumRainM3);
    expect(computeThroughputMassError(lw)).toBe(computeThroughputMassError(lc));
    expect(computeThroughputMassError(lw)).toBeLessThan(1e-6);
  }, 60_000);
});
