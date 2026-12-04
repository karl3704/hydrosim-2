import { describe, expect, it } from 'vitest';
import { type ComputeBackend } from '../../src/core/engine/computeBackend';
import { SimEngine } from '../../src/core/engine/simEngine';
import { createWasmSweRuntime } from '../../src/core/engine/wasm/wasmSweRuntime';
import { WasmSweBackend } from '../../src/core/engine/wasmSweBackend';
import { computeThroughputMassError } from '../../src/core/hydro/massBalance';
import { type SimStateArena } from '../../src/core/state/arena';
import { CpuTsBackend } from '../../src/core/swe/stepSwe';
import { buildFlowGrid, upstreamMask } from '../../src/io/openData/catchmentDelineation';
import { applyCatchmentToScenario, computeCatchmentOutlet } from '../../src/io/openData/catchmentOutlet';
import { applyRiverBoundaries, buildRiverBoundarySpecs } from '../../src/io/openData/riverBoundaries';
import { findMainExitCell, segmentAtBorderCell } from '../../src/io/openData/riverEntries';
import { findWallEntries } from '../../src/io/openData/wallEntries';
import { deserializeScenario, serializeScenario } from '../../src/io/scenarioCodec';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { type ScenarioFileV1 } from '../../src/io/scenarioTypes';
import { createPresetScenario } from '../../src/presets/presetRegistry';

/**
 * Session 25.3 — inflow for cut rivers. Contracts:
 *  - an `'inflow'` through the map wall (`wallCells`) delivers exactly Q·t, keeps mass < 1e-6 and leaves the
 *    outside dry, and the TypeScript and WebAssembly backends stay bit-identical (no kernel changes),
 *  - a downstream rating stage (`'fixed_stage'` series) keeps mass < 1e-6.
 */
const FIELDS = ['h', 'qx', 'qy', 'layerTheta', 'canopyStorage', 'activeTiles'] as const;
const NO_RAIN = { segments: [{ durationSec: 3600, intensityMmPerHr: 0, tempC: 15 }] };

function bitDiffs(a: SimStateArena, b: SimStateArena): number {
  let d = 0;
  for (const f of FIELDS) { const x = a[f]; const y = b[f]; for (let i = 0; i < x.length; i++) if (!Object.is(x[i], y[i])) d++; }
  return d;
}

function engineFor(s: ScenarioFileV1, arena: SimStateArena, backend: ComputeBackend): SimEngine {
  return new SimEngine({
    arena, boundaries: s.boundaries, gauges: s.gauges, hyetograph: s.hyetograph, season: s.season,
    buildings: s.v2Data?.buildings ?? [], backend, syncVegetationOnInit: false,
  });
}

/** Catchment part of a preset valley without its upper half: the river must enter through the divide wall. */
function partWithoutUpstream(id: 'pi5-valley-256' | 'floodplain-levee') {
  const base = { ...createPresetScenario(id, { nx: 48, ny: 48, dx: 5 }), hyetograph: NO_RAIN };
  const z = hydrateScenarioToArena(base).arena.z;
  const grid = buildFlowGrid(z, 48, 48);
  let outlet = -1;
  for (let y = 3; y < 45; y++) for (let x = 3; x < 45; x++) {
    const i = y * 48 + x;
    if (outlet < 0 || grid.acc[i]! > grid.acc[outlet]!) outlet = i;
  }
  const mask = upstreamMask(grid, outlet);
  // Walk up the main stream to a cell with ~half the upstream area and cut everything above it away.
  let cut = outlet;
  for (let guard = 0; guard < 200; guard++) {
    let donor = -1;
    for (let i = 0; i < grid.acc.length; i++) {
      const x = i % 48; const y = Math.floor(i / 48); const cx = cut % 48; const cy = Math.floor(cut / 48);
      if (Math.max(Math.abs(x - cx), Math.abs(y - cy)) !== 1 || mask[i] !== 1) continue;
      const k = grid.dir[i]!; const dx = [1, 1, 0, -1, -1, -1, 0, 1][k]; const dy = [0, 1, 1, 1, 0, -1, -1, -1][k];
      if (k >= 0 && x + dx! === cx && y + dy! === cy && (donor < 0 || grid.acc[i]! > grid.acc[donor]!)) donor = i;
    }
    if (donor < 0 || grid.acc[donor]! < grid.acc[outlet]! * 0.45) break;
    cut = donor;
  }
  const upper = upstreamMask(grid, cut);
  const part = Uint8Array.from(mask, (v, i) => (v === 1 && upper[i] === 0 ? 1 : 0));
  const out = computeCatchmentOutlet(grid, part);
  return { s: applyCatchmentToScenario(base, part, out), grid, part };
}

function runPair(s: ScenarioFileV1, simSec: number) {
  const runtime = createWasmSweRuntime(s.grid)!;
  const ta = hydrateScenarioToArena(s).arena;
  const wa = hydrateScenarioToArena(s, { allocator: runtime.allocator }).arena;
  const backend = new WasmSweBackend(runtime);
  const cpu = engineFor(s, ta, new CpuTsBackend());
  const wasm = engineFor(s, wa, backend);
  expect(backend.isAccelerating(wa)).toBe(true);
  let steps = 0;
  while (cpu.getSimTimeSec() < simSec) {
    const rc = cpu.step(2, { reconcileMassBalance: steps % 25 === 0 });
    const rw = wasm.step(2, { reconcileMassBalance: steps % 25 === 0 });
    expect(Object.is(rc.dtUsedSec, rw.dtUsedSec)).toBe(true);
    steps++;
  }
  return { cpu, wasm, ta, wa, steps };
}

describe('Session 25.3 — inflow for cut rivers (physics)', () => {
  it.each(['pi5-valley-256', 'floodplain-levee'] as const)(
    '%s part without its upper half: wall inflow delivers Q·t, mass < 1e-6, outside dry, TS ↔ WASM bit-identical',
    (id) => {
      const { s, grid, part } = partWithoutUpstream(id);
      const entries = findWallEntries(grid, part, 25 / 1e6, 0.0005);
      expect(entries.length).toBeGreaterThan(0);
      const e = entries[0]!;
      const q = 0.8;
      const specs = buildRiverBoundarySpecs([{
        plan: { id: 'w', target: { kind: 'wall', side: e.side, cells: e.cells }, areaKm2: e.areaKm2, reliefM: e.reliefM, reachesEdge: false },
        series: [{ tSec: 0, value: q }],
      }], null, 75, NO_RAIN);
      const applied = applyRiverBoundaries(s, specs, grid);
      expect(applied.dropped).toBe(0);
      const scenario = deserializeScenario(serializeScenario(applied.scenario));
      expect(scenario.boundaries.at(-1)?.wallCells).toEqual(e.cells);
      const simSec = 600;
      const { cpu, wasm, ta, wa, steps } = runPair(scenario, simSec);
      expect(steps).toBeGreaterThan(20);
      expect(bitDiffs(ta, wa)).toBe(0);
      const mc = cpu.getHydroDiagnostics().massBalance; const mw = wasm.getHydroDiagnostics().massBalance;
      expect(mw.cumInflowM3).toBe(mc.cumInflowM3);
      expect(mc.cumInflowM3).toBeGreaterThan(q * cpu.getSimTimeSec() * (1 - 1e-6));
      expect(mc.cumInflowM3).toBeLessThan(q * cpu.getSimTimeSec() * (1 + 1e-6));
      expect(computeThroughputMassError(mc)).toBeLessThan(1e-6);
      for (let i = 0; i < ta.cellCount; i++) if (ta.domain.state!.mask[i] === 0) expect(ta.h[i]).toBe(0);
      // The water really enters at the wall: the entry cells are wet.
      expect(e.cells.some((c) => ta.h[c]! > 0)).toBe(true);
      // Session 25.4: the automatic inflow gauge just inside the wall shows the river in the hydrograph (+Q = coming in).
      expect(scenario.gauges.map((g) => g.id)).toContain('river-inflow-1');
      const g = cpu.getGaugeStats().find((st) => st.id === 'river-inflow-1')!;
      const vIn = q * cpu.getSimTimeSec();
      expect(g.cumVolumeM3).toBeGreaterThan(0.5 * vIn);
      expect(g.cumVolumeM3).toBeLessThan(1.02 * vIn);
      expect(g.lastDischargeM3s).toBeGreaterThan(0.5 * q);
    }, 90_000);

  it('a downstream rating stage (fixed_stage series) on the rectangle exit keeps mass < 1e-6', () => {
    const base = createPresetScenario('pi5-valley-256', { nx: 48, ny: 48, dx: 5 });
    const z = hydrateScenarioToArena(base).arena.z;
    const grid = buildFlowGrid(z, 48, 48);
    const seg = segmentAtBorderCell(grid, findMainExitCell(grid))!;
    expect(seg).not.toBeNull();
    const specs = buildRiverBoundarySpecs([], {
      segment: seg, mode: 'rating', stageDepthM: 0, bedZ: grid.filled[seg.cell]!, slope: 0.01, mapAreaKm2: 0.06, mapReliefM: 30,
    }, 80, base.hyetograph);
    expect(specs[0]!.type).toBe('fixed_stage');
    const { scenario } = applyRiverBoundaries(base, specs);
    const { cpu } = runPair(scenario, 300);
    expect(computeThroughputMassError(cpu.getHydroDiagnostics().massBalance)).toBeLessThan(1e-6);
  }, 90_000);
});
