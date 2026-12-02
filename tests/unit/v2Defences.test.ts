import { describe, expect, it } from 'vitest';
import { SimEngine } from '../../src/core/engine/simEngine';
import { computeArenaStorage } from '../../src/core/hydro/massBalance';
import { NO_BARRIER, barrierXIndex, barrierYIndex, cellIndex, createSimStateArena } from '../../src/core/state/arena';
import { DEFAULT_SOIL_PROFILES, applySoilProfileToArena } from '../../src/core/state/soilProfiles';
import { VEG_TYPES } from '../../src/core/state/vegetationSpecs';
import { CpuTsBackend } from '../../src/core/swe/stepSwe';
import { applyVegetationToArena, stepInterceptionAndRainfall } from '../../src/core/vegetation/interception';
import {
  applyDefence,
  clearDefenceSystem,
  computeAnnuityFactor,
  computeDefenceBudgetLedger,
  createDefenceSystem,
  evaluateDefenceBenefitCost,
  removeDefence,
  setDefenceBudgetCap,
  setMobileBarrierDeployed,
} from '../../src/core/v2/defences';
import { createPresetScenario } from '../../src/presets/presetRegistry';
import { applyEditorBrush } from '../../src/worker/brushApplier';
import { type WorkerEvent } from '../../src/worker/protocol';
import { SimWorkerRuntime } from '../../src/worker/workerRuntime';

function makeArena(nx = 16, ny = 16, dx = 2) {
  const arena = createSimStateArena({ nx, ny, dx, nLayers: 6, tileSize: 16 });
  const defaultLayers = Object.values(DEFAULT_SOIL_PROFILES)[0]!.layers;
  applySoilProfileToArena(arena, defaultLayers);
  applyVegetationToArena(arena, VEG_TYPES.BARE, 0, 'summer', true);
  arena.z.fill(10);
  return arena;
}

describe('v2 Flood Defences & Budget Ledger', () => {
  it('applies, stacks, and deterministically rolls back floodwalls and levees', () => {
    const arena = makeArena(16, 16, 2);
    const fIdx = barrierXIndex(16, 8, 5);
    arena.barrierX[fIdx] = 10.5; // Pre-existing baseline sill

    const sys = createDefenceSystem(arena);
    applyDefence(arena, sys, {
      id: 'levee-1',
      kind: 'levee',
      heightAboveBedM: 1.5,
      faces: [
        { axis: 'x', x: 8, y: 5 },
        { axis: 'x', x: 8, y: 6 },
      ],
    });
    expect(arena.barrierX[fIdx]).toBeCloseTo(11.5, 5);
    expect(arena.barrierX[barrierXIndex(16, 8, 6)]).toBeCloseTo(11.5, 5);

    applyDefence(arena, sys, {
      id: 'wall-1',
      kind: 'floodwall',
      faces: [{ axis: 'x', x: 8, y: 5, crestM: 12.8 }],
    });
    expect(arena.barrierX[fIdx]).toBeCloseTo(12.8, 5);

    // Removing higher floodwall restores underlying levee crest
    expect(removeDefence(arena, sys, 'wall-1')).toBe(true);
    expect(arena.barrierX[fIdx]).toBeCloseTo(11.5, 5);

    // Removing levee restores pre-existing baseline sill & NO_BARRIER on untouched face
    expect(removeDefence(arena, sys, 'levee-1')).toBe(true);
    expect(arena.barrierX[fIdx]).toBeCloseTo(10.5, 5);
    expect(arena.barrierX[barrierXIndex(16, 8, 6)]).toBe(NO_BARRIER);
    expect(removeDefence(arena, sys, 'nonexistent')).toBe(false);
  });

  it('deploys/retracts mobile barriers and tracks per-event deployment costs', () => {
    const arena = makeArena(16, 16, 2);
    const sys = createDefenceSystem(arena);
    const fIdx = barrierYIndex(16, 4, 8);

    const mb = applyDefence(arena, sys, {
      id: 'mobile-1',
      kind: 'mobile_barrier',
      deployed: false,
      heightAboveBedM: 2.0,
      faces: [
        { axis: 'y', x: 4, y: 8 },
        { axis: 'y', x: 5, y: 8 },
      ],
    });
    expect(arena.barrierY[fIdx]).toBe(NO_BARRIER);
    expect(mb.deploymentCount).toBe(0);
    expect(mb.cost.deploymentCostEur).toBe(0);

    setMobileBarrierDeployed(arena, sys, 'mobile-1', true);
    expect(arena.barrierY[fIdx]).toBeCloseTo(12.0, 5);
    expect(mb.deploymentCount).toBe(1);
    const firstDeployCost = mb.cost.deploymentCostEur;
    expect(firstDeployCost).toBeGreaterThan(0);

    setMobileBarrierDeployed(arena, sys, 'mobile-1', false);
    expect(arena.barrierY[fIdx]).toBe(NO_BARRIER);
    expect(mb.deploymentCount).toBe(1);

    setMobileBarrierDeployed(arena, sys, 'mobile-1', true);
    expect(mb.deploymentCount).toBe(2);
    expect(mb.cost.deploymentCostEur).toBeCloseTo(firstDeployCost * 2, 5);
  });

  it('conserves mass (< 1e-6) during retention basin excavation, SWE routing, and rollback', () => {
    const buildValley = (withBasin: boolean) => {
      const arena = makeArena(32, 16, 2);
      // Gentle slope west -> east
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 32; x++) {
          arena.z[cellIndex(32, x, y)] = 10 - x * 0.08;
        }
      }
      // Initial flood pulse on the west side
      for (let y = 4; y < 12; y++) {
        for (let x = 2; x < 6; x++) {
          arena.h[cellIndex(32, x, y)] = 0.8;
        }
      }
      const sys = createDefenceSystem(arena);
      const massBefore = computeArenaStorage(arena).totalM3;
      if (withBasin) {
        const basinCells: [number, number][] = [];
        for (let y = 3; y < 13; y++) {
          for (let x = 10; x < 16; x++) basinCells.push([x, y]);
        }
        const basin = applyDefence(arena, sys, {
          id: 'basin-1',
          kind: 'retention_basin',
          cells: basinCells,
          excavationDepthM: 1.5,
          weirFaces: Array.from({ length: 10 }, (_, k) => ({ axis: 'x' as const, x: 16, y: 3 + k, crestM: 9.5 })),
        });
        expect(basin.cost.storageVolumeM3).toBeCloseTo(basinCells.length * 4 * 1.5, 5);
      }
      // Excavation & weir placement must not create/destroy water mass
      expect(Math.abs(computeArenaStorage(arena).totalM3 - massBefore)).toBeLessThan(1e-9);

      const engine = new SimEngine({
        arena,
        boundaries: [
          { side: 'N', rangeStart: 0, rangeEnd: 31, type: 'wall' },
          { side: 'S', rangeStart: 0, rangeEnd: 31, type: 'wall' },
          { side: 'W', rangeStart: 0, rangeEnd: 15, type: 'wall' },
          { side: 'E', rangeStart: 0, rangeEnd: 15, type: 'wall' },
        ],
        gauges: [],
        hyetograph: { segments: [{ durationSec: 600, intensityMmPerHr: 0, tempC: 15 }] },
        season: 'summer',
        backend: new CpuTsBackend(),
        enableSubsurface: false,
        enableLateralFlow: false,
        enableEt: false,
      });

      for (let step = 0; step < 60; step++) engine.step(0.25);
      const ledger = engine.getTelemetry().massBalance;
      expect(Math.abs(ledger.relativeError)).toBeLessThan(1e-6);

      // Measure downstream water volume (x >= 20)
      let downstreamVol = 0;
      for (let y = 0; y < 16; y++) {
        for (let x = 20; x < 32; x++) downstreamVol += arena.h[cellIndex(32, x, y)]! * 4;
      }

      // Rolling back retention basin mid-run also conserves water mass exactly
      const massBeforeRollback = computeArenaStorage(arena).totalM3;
      clearDefenceSystem(arena, sys);
      expect(Math.abs(computeArenaStorage(arena).totalM3 - massBeforeRollback)).toBeLessThan(1e-9);
      return downstreamVol;
    };

    const downstreamNoBasin = buildValley(false);
    const downstreamWithBasin = buildValley(true);
    expect(downstreamNoBasin).toBeGreaterThan(0);
    expect(downstreamWithBasin).toBeLessThan(downstreamNoBasin * 0.5);
  });

  it('applies afforestation and conservatively drips canopy water on rollback (< 1e-6)', () => {
    const arena = makeArena(16, 16, 2);
    const sys = createDefenceSystem(arena);
    const forestCells: [number, number][] = [
      [3, 3], [3, 4], [4, 3], [4, 4],
    ];
    applyDefence(arena, sys, {
      id: 'forest-1',
      kind: 'afforestation',
      cells: forestCells,
      vegType: VEG_TYPES.CONIFEROUS_FOREST,
      vegAgeYears: 25,
    }, 'summer');

    const c0 = cellIndex(16, 3, 3);
    expect(arena.vegType[c0]).toBe(VEG_TYPES.CONIFEROUS_FOREST);
    expect(arena.lai[c0]).toBeGreaterThan(4);
    expect(arena.manningN[c0]).toBeGreaterThan(0.08);

    // Rain fills canopy storage on afforested cells
    stepInterceptionAndRainfall(arena, 10 / 3600000, 600);
    expect(arena.canopyStorage[c0]).toBeGreaterThan(0);

    const massBefore = computeArenaStorage(arena).totalM3;
    clearDefenceSystem(arena, sys, 'summer');
    const massAfter = computeArenaStorage(arena).totalM3;

    expect(arena.vegType[c0]).toBe(VEG_TYPES.BARE);
    expect(arena.canopyStorage[c0]).toBe(0);
    expect(Math.abs(massAfter - massBefore) / Math.max(massBefore, 1e-3)).toBeLessThan(1e-6);
  });

  it('aggregates CapEx/OpEx/NPV budget ledger, enforces budget cap, and propagates BCR uncertainty bands', () => {
    const arena = makeArena(16, 16, 2);
    const sys = createDefenceSystem(arena, { budgetCapEur: 25000, horizonYears: 30, discountRate: 0.03 });

    applyDefence(arena, sys, {
      id: 'wall-a',
      kind: 'floodwall',
      heightAboveBedM: 2.0,
      faces: [
        { axis: 'x', x: 5, y: 2 },
        { axis: 'x', x: 5, y: 3 },
      ],
    });
    applyDefence(arena, sys, {
      id: 'forest-a',
      kind: 'afforestation',
      cells: [[1, 1], [1, 2], [2, 1], [2, 2]],
    });

    const ledger = computeDefenceBudgetLedger(sys);
    expect(ledger.measureCount).toBe(2);
    expect(ledger.byKind.floodwall.count).toBe(1);
    expect(ledger.byKind.floodwall.lengthM).toBe(4);
    expect(ledger.byKind.afforestation.count).toBe(1);
    expect(ledger.byKind.afforestation.areaM2).toBe(16);
    expect(ledger.totalCapexEur).toBeGreaterThan(0);
    expect(ledger.totalAnnualOpexEur).toBeGreaterThan(0);
    expect(ledger.totalNpvCostEur).toBeLessThan(ledger.totalLifecycleCostEur);
    expect(ledger.totalNpvCostEur).toBeCloseTo(
      ledger.totalCapexEur + ledger.totalAnnualOpexEur * computeAnnuityFactor(30, 0.03),
      5,
    );
    expect(ledger.overBudget).toBe(false);
    expect(ledger.remainingBudgetEur).toBeCloseTo(25000 - ledger.totalCapexEur, 5);

    setDefenceBudgetCap(sys, 1000);
    expect(computeDefenceBudgetLedger(sys).overBudget).toBe(true);

    const bcr = evaluateDefenceBenefitCost(ledger, { low: 40000, median: 70000, high: 110000 });
    expect(bcr.benefitCostRatio.low).toBeLessThan(bcr.benefitCostRatio.median);
    expect(bcr.benefitCostRatio.median).toBeLessThan(bcr.benefitCostRatio.high);
    expect(bcr.netBenefitEur.median).toBeCloseTo(70000 - ledger.totalNpvCostEur, 5);
  });

  it('wires apply_defence, toggle_mobile_barrier, and remove_defence through Worker brush pipeline', () => {
    const events: WorkerEvent[] = [];
    const runtime = new SimWorkerRuntime({
      postEvent: (evt) => events.push(evt),
    });
    const scenario = createPresetScenario('pi5-valley-256', { nx: 32, ny: 32 });
    runtime.handleCommand({ type: 'LOAD_SCENARIO', scenario });

    const rev0 = runtime.getTerrainRevision();
    runtime.handleCommand({
      type: 'APPLY_BRUSH',
      brush: {
        kind: 'apply_defence',
        defence: {
          id: 'mb-worker-1',
          kind: 'mobile_barrier',
          deployed: true,
          heightAboveBedM: 1.8,
          faces: [{ axis: 'x', x: 10, y: 10 }],
        },
      },
    });
    expect(runtime.getTerrainRevision()).toBe(rev0 + 1);
    const sys = runtime.getDefenceSystem()!;
    expect(computeDefenceBudgetLedger(sys).measureCount).toBe(1);

    runtime.handleCommand({
      type: 'APPLY_BRUSH',
      brush: { kind: 'toggle_mobile_barrier', defenceId: 'mb-worker-1', deployed: false },
    });
    expect(sys.byId.get('mb-worker-1')?.deployed).toBe(false);

    runtime.handleCommand({
      type: 'APPLY_BRUSH',
      brush: { kind: 'remove_defence', defenceId: 'mb-worker-1' },
    });
    expect(computeDefenceBudgetLedger(sys).measureCount).toBe(0);

    // Invalid toggle emits ERROR event rather than crashing
    runtime.handleCommand({
      type: 'APPLY_BRUSH',
      brush: { kind: 'toggle_mobile_barrier', defenceId: 'missing-id', deployed: true },
    });
    expect(events.some((e) => e.type === 'ERROR' && e.commandType === 'APPLY_BRUSH')).toBe(true);

    // Direct applyEditorBrush requires an active DefenceSystem (P2-11)
    const arena = makeArena(16, 16, 2);
    const engine = new SimEngine({
      arena, boundaries: [], gauges: [],
      hyetograph: { segments: [{ durationSec: 60, intensityMmPerHr: 0, tempC: 15 }] },
      season: 'summer', backend: new CpuTsBackend(),
    });
    expect(() => applyEditorBrush(engine, {
      kind: 'apply_defence',
      defence: { id: 'one-shot', kind: 'levee', heightAboveBedM: 1.2, faces: [{ axis: 'x', x: 4, y: 4 }] },
    })).toThrow(RangeError);
    const directSys = createDefenceSystem(arena);
    const res = applyEditorBrush(engine, {
      kind: 'apply_defence',
      defence: { id: 'one-shot', kind: 'levee', heightAboveBedM: 1.2, faces: [{ axis: 'x', x: 4, y: 4 }] },
    }, directSys);
    expect(res.terrainChanged).toBe(true);
    expect(res.massResetNeeded).toBe(false);
    expect(arena.barrierX[barrierXIndex(16, 4, 4)]).toBeCloseTo(11.2, 5);
    runtime.dispose();
  });
});
