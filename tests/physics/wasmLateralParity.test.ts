import { afterEach, describe, expect, it } from 'vitest';
import { type ComputeBackend } from '../../src/core/engine/computeBackend';
import { type HydroKernels } from '../../src/core/engine/hydroKernels';
import { SimEngine } from '../../src/core/engine/simEngine';
import { createWasmSweRuntime, estimateWasmSweBytes } from '../../src/core/engine/wasm/wasmSweRuntime';
import { WasmSweBackend } from '../../src/core/engine/wasmSweBackend';
import { computeThroughputMassError } from '../../src/core/hydro/massBalance';
import { createGridConfig, createSimStateArena, type SimStateArena } from '../../src/core/state/arena';
import { installDomainMask } from '../../src/core/state/domainMask';
import { createLateralFlowWorkspace, type LateralFlowWorkspace } from '../../src/core/subsurface/darcyFlux';
import { createSubsurfaceCarryState, type SubsurfaceCarryState } from '../../src/core/subsurface/infiltration';
import { stepLateralFlow, type LateralFlowParams } from '../../src/core/subsurface/lateralFlow';
import { CpuTsBackend } from '../../src/core/swe/stepSwe';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { createPresetScenario, PRESET_IDS } from '../../src/presets/presetRegistry';

/**
 * Session 27.1 — lateral Darcy/Dupuit throughflow in WebAssembly must reproduce `stepLateralFlow`'s TypeScript
 * loops BIT FOR BIT: soil moisture, depth, both carry pairs, the workspace outputs (exfiltration cells), the tile
 * wake-ups and every returned volume — on awkward random states and inside the coupled engine on every preset.
 */

const N = 48;

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

function sameBits(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
  return true;
}

/** Wet, uneven soil: empty and sealed layers, unknown material ids, overfilled layers, stale carries. */
function seedSoil(a: SimStateArena, c: SubsurfaceCarryState, seed: number): void {
  const r = lcg(seed);
  const { cellCount } = a; const nL = a.config.nLayers;
  for (let i = 0; i < cellCount; i++) {
    a.z[i] = 100 + 8 * Math.sin(i * 0.05) + 3 * r();
    a.h[i] = r() < 0.5 ? 0 : 0.3 * r() * r();
    c.hPrev[i] = r() < 0.8 ? a.h[i]! : 0.01 * r();
    c.hCarry[i] = (r() - 0.5) * 1e-9;
  }
  for (let k = 0; k < nL; k++) {
    for (let i = 0; i < cellCount; i++) {
      const idx = k * cellCount + i;
      const u = r();
      a.layerDz[idx] = u < 0.04 ? 0 : 0.05 + 1.5 * r();
      a.layerPorosity[idx] = u > 0.97 ? 0 : 0.3 + 0.2 * r();
      a.layerKs[idx] = r() < 0.05 ? 0 : 10 ** (-7 + 3 * r());
      a.layerMatId[idx] = r() < 0.03 ? 200 : Math.floor(r() * 12);
      const phi = a.layerPorosity[idx]!;
      a.layerTheta[idx] = r() < 0.08 ? phi * (1 + 0.05 * r()) : phi * (0.2 + 0.8 * r()); // some overfilled
      c.thetaPrev[idx] = r() < 0.85 ? a.layerTheta[idx]! : 0.1 * r();
      c.thetaCarry[idx] = (r() - 0.5) * 1e-9;
    }
  }
  a.activeTiles.fill(0);
}

interface Side { arena: SimStateArena; carry: SubsurfaceCarryState; ws: LateralFlowWorkspace }

describe('Session 27.1 — bit-exact WebAssembly lateral flow', () => {
  // These tests are long and synchronous. Between tests Vitest only yields microtasks, so without a real
  // macrotask the worker could not answer its RPC heartbeat for the whole file (> 60 s on CI → "Timeout
  // calling onTaskUpdate" although every test passed). One zero-delay timer per test lets the worker breathe.
  afterEach(() => new Promise<void>((resolve) => { setTimeout(resolve, 0); }));

  it('matches the TypeScript loops on randomized soil states and parameter sets', () => {
    const cfg = createGridConfig({ nx: N, ny: N, dx: 3 });
    const runtime = createWasmSweRuntime(cfg)!;
    expect(runtime.tier).toBe('swe+canopy+soil');
    const kernel = runtime.kernels.hydro?.lateralFlow;
    expect(kernel).toBeTypeOf('function');
    const mkSide = (wasm: boolean): Side => {
      const arena = createSimStateArena(cfg, wasm ? runtime.allocator : undefined);
      return { arena, carry: createSubsurfaceCarryState(arena), ws: createLateralFlowWorkspace(arena) };
    };
    const w = mkSide(true); const j = mkSide(false);
    expect(w.arena.layerTheta.buffer).not.toBe(j.arena.layerTheta.buffer);
    let ran = 0; let exfilCases = 0;
    const counted = (...args: Parameters<NonNullable<typeof kernel>>) => { const r = kernel!(...args); if (r) ran++; return r; };
    const paramSets: Partial<LateralFlowParams>[] = [
      {}, { coupleSurfaceHead: false }, { horizontalAnisotropy: 3.7, maxSubsteps: 2 }, { horizontalAnisotropy: 0.4 },
    ];
    for (let seed = 1; seed <= 4; seed++) {
      for (const params of paramSets) {
        seedSoil(w.arena, w.carry, seed); seedSoil(j.arena, j.carry, seed);
        for (const dt of [2, 20]) {
          const rw = stepLateralFlow(w.arena, dt, { params, carry: w.carry, workspace: w.ws, kernel: counted });
          const rj = stepLateralFlow(j.arena, dt, { params, carry: j.carry, workspace: j.ws });
          expect(rw.substepsUsed).toBe(rj.substepsUsed);
          expect(Object.is(rw.lateralVolumeM3, rj.lateralVolumeM3)).toBe(true);
          expect(Object.is(rw.upwardCascadeVolumeM3, rj.upwardCascadeVolumeM3)).toBe(true);
          expect(Object.is(rw.exfiltratedVolumeM3, rj.exfiltratedVolumeM3)).toBe(true);
          expect(rw.exfiltratingCellCount).toBe(rj.exfiltratingCellCount);
          if (rj.exfiltratingCellCount > 0) exfilCases++;
          for (const [a, b] of [
            [w.arena.layerTheta, j.arena.layerTheta], [w.arena.h, j.arena.h], [w.carry.thetaPrev, j.carry.thetaPrev],
            [w.carry.thetaCarry, j.carry.thetaCarry], [w.carry.hPrev, j.carry.hPrev], [w.carry.hCarry, j.carry.hCarry],
            [w.ws.exfilCells, j.ws.exfilCells], [w.arena.activeTiles, j.arena.activeTiles], [w.ws.head, j.ws.head],
          ] as const) {
            expect(sameBits(a, b)).toBe(true);
          }
        }
      }
    }
    expect(ran).toBe(32);
    expect(exfilCases).toBeGreaterThan(8); // the cascade, Dunne exfiltration and tile wake-ups were exercised
  }, 120_000);

  it('declines heap arrays (TypeScript runs instead) and the smaller tiers carry no lateral kernel', () => {
    const cfg = createGridConfig({ nx: 32, ny: 32, dx: 1 });
    const runtime = createWasmSweRuntime(cfg)!;
    const heap = createSimStateArena(cfg);
    const kernel = runtime.kernels.hydro!.lateralFlow!;
    expect(kernel(heap, createLateralFlowWorkspace(heap), createSubsurfaceCarryState(heap))).toBeNull();
    // spin-up buffers stay on the heap, so they never use up the engine's fixed memory
    const wasmArena = createSimStateArena(cfg, runtime.allocator);
    const spinCarry = createSubsurfaceCarryState(wasmArena, { heap: true });
    expect(spinCarry.thetaPrev.buffer).not.toBe(wasmArena.layerTheta.buffer);
    expect(createLateralFlowWorkspace(wasmArena, { heap: true }).head.buffer).not.toBe(wasmArena.layerTheta.buffer);
    const canopyOnly = createWasmSweRuntime(cfg, { soil: false })!;
    expect(canopyOnly.tier).toBe('swe+canopy');
    expect(canopyOnly.kernels.hydro?.lateralFlow).toBeUndefined();
    expect(canopyOnly.allocator.placesSoilFields).toBe(false);
    expect(createWasmSweRuntime(cfg, { canopy: false })!.tier).toBe('swe');
    expect(estimateWasmSweBytes(cfg, 'swe+canopy+soil') - estimateWasmSweBytes(cfg, 'swe+canopy'))
      .toBeGreaterThanOrEqual(32 * 32 * (cfg.nLayers * 25 + 51));
  });

  function coupled(id: string, shaped: boolean) {
    const scenario = createPresetScenario(id, { nx: 64, ny: 64, dx: 4 });
    const runtime = createWasmSweRuntime(scenario.grid)!;
    const backend = new WasmSweBackend(runtime);
    const inner = backend.getHydroKernels()!;
    let lateralRuns = 0;
    const lf = inner.lateralFlow!;
    const counted: HydroKernels = { ...inner, lateralFlow: (...a) => { const r = lf(...a); if (r) lateralRuns++; return r; } };
    backend.getHydroKernels = () => counted;
    const mk = (arena: SimStateArena, b: ComputeBackend) => {
      if (shaped) {
        const mask = new Uint8Array(arena.cellCount);
        for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) mask[y * 64 + x] = (x - 30) ** 2 + (y - 33) ** 2 < 27 ** 2 ? 1 : 0;
        installDomainMask(arena, mask, 'outfall');
      }
      return new SimEngine({
        arena, boundaries: scenario.boundaries, gauges: scenario.gauges, hyetograph: scenario.hyetograph,
        season: scenario.season, backend: b, syncVegetationOnInit: false,
      });
    };
    const cpu = mk(hydrateScenarioToArena(scenario).arena, new CpuTsBackend());
    const wasm = mk(hydrateScenarioToArena(scenario, { allocator: runtime.allocator }).arena, backend);
    let steps = 0;
    while (cpu.getSimTimeSec() < 1200) {
      const a = cpu.step(2, { reconcileMassBalance: steps % 25 === 0 });
      const b = wasm.step(2, { reconcileMassBalance: steps % 25 === 0 });
      expect(Object.is(a.dtUsedSec, b.dtUsedSec)).toBe(true);
      steps++;
    }
    return { cpu, wasm, lateralRuns };
  }

  it.each(PRESET_IDS.flatMap((id) => [[id, false], [id, true]] as const))(
    'coupled preset %s (map shape %s) stays bit-identical to CpuTsBackend',
    (id, shaped) => {
      const { cpu, wasm, lateralRuns } = coupled(id, shaped);
      expect(lateralRuns).toBeGreaterThan(20); // every slow flush took the WebAssembly path
      for (const f of ['h', 'qx', 'qy', 'layerTheta', 'canopyStorage', 'snowSwe', 'activeTiles'] as const) {
        expect(sameBits(cpu.arena[f], wasm.arena[f])).toBe(true);
      }
      const lc = cpu.getHydroDiagnostics().massBalance; const lw = wasm.getHydroDiagnostics().massBalance;
      expect(lw.cumRainM3).toBe(lc.cumRainM3);
      expect(computeThroughputMassError(lw)).toBe(computeThroughputMassError(lc));
      expect(computeThroughputMassError(lw)).toBeLessThan(1e-6);
    },
    60_000,
  );
});
