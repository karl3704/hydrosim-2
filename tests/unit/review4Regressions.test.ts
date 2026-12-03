import { describe, expect, it } from 'vitest';
import { SimEngine } from '../../src/core/engine/simEngine';
import { computeThroughputMassError } from '../../src/core/hydro/massBalance';
import {
  NO_BARRIER, barrierXIndex, cellIndex, createGridConfig, createSimStateArena,
} from '../../src/core/state/arena';
import { DEFAULT_SOIL_PROFILES, applySoilProfileToArena } from '../../src/core/state/soilProfiles';
import { VEG_TYPES } from '../../src/core/state/vegetationSpecs';
import { CpuTsBackend } from '../../src/core/swe/stepSwe';
import { createBuildingSystem, stepBuildings } from '../../src/core/v2/buildings';
import {
  FLOOD_HAZARD_THRESHOLD_M, assessFloodDamage, createDamageHazardTracker,
  evaluateBuildingDamage, evaluateDefenceDamageRoi, recordDamageHazardStep,
} from '../../src/core/v2/damage';
import {
  applyDefence, computeAnnuityFactor, createDefenceSystem, removeDefence, setMobileBarrierDeployed,
} from '../../src/core/v2/defences';
import { deserializeScenario, hydrateScenarioToArena, serializeScenario } from '../../src/io/scenarioCodec';
import { createPresetScenario } from '../../src/presets/presetRegistry';
import { SceneManager } from '../../src/renderer/sceneManager';
import { materializeScenarioFromBuffer } from '../../src/ui/editor/scenarioExport';
import { applyBrushToScenarioBuffer, createEditableScenarioBuffer } from '../../src/ui/editor/scenarioSync';
import { SimController } from '../../src/ui/simController';
import { applyEditorBrush } from '../../src/worker/brushApplier';
import { type WorkerCommand, type WorkerEvent } from '../../src/worker/protocol';
import { V2WorkerState } from '../../src/worker/v2WorkerState';
import { SimWorkerClient, type WorkerPortLike } from '../../src/worker/workerClient';
import { SimWorkerRuntime } from '../../src/worker/workerRuntime';

function createInProcessPair(): { client: SimWorkerClient; runtime: SimWorkerRuntime; events: WorkerEvent[] } {
  const listeners = new Set<(ev: MessageEvent<WorkerEvent>) => void>();
  const events: WorkerEvent[] = [];
  const runtime = new SimWorkerRuntime({
    postEvent: (event, transfer) => {
      const delivered = structuredClone(event, { transfer });
      events.push(delivered);
      const msgEv = { data: delivered } as MessageEvent<WorkerEvent>;
      for (const l of listeners) l(msgEv);
    },
  });
  const port: WorkerPortLike = {
    postMessage: (command: WorkerCommand, transfer?: Transferable[]) => {
      const xfer = transfer ?? [];
      const delivered = xfer.length > 0 ? structuredClone(command, { transfer: xfer }) : structuredClone(command);
      runtime.handleCommand(delivered);
    },
    addEventListener: (_t, l) => listeners.add(l),
    removeEventListener: (_t, l) => listeners.delete(l),
    terminate: () => runtime.dispose(),
  };
  return { client: new SimWorkerClient(port), runtime, events };
}

describe('Review #4 Regressions — P0 Lifecycle, P1 Composition, Damage & ROI', () => {
  it('P0-1: mid-run building add/remove preserves cellars, structural states & < 1e-6 mass conservation', () => {
    const scenario = createPresetScenario('floodplain-town', { nx: 32, ny: 32, dx: 4 });
    const { arena } = hydrateScenarioToArena(scenario);
    const v2 = new V2WorkerState(arena, scenario);
    const engine = new SimEngine({
      arena, boundaries: scenario.boundaries, gauges: scenario.gauges,
      hyetograph: scenario.hyetograph, season: scenario.season,
      buildings: v2.getBuildingSpecs(), backend: new CpuTsBackend(), syncVegetationOnInit: false,
    });

    // Seed floodwater around building #1 so its cellar fills and its load is recorded.
    const b1 = engine.getBuildings()[0]!;
    for (const f of b1.perimeterFaces) arena.h[f.outsideCellIndex] = 1.1;
    engine.resetMassLedger();
    engine.advance(30);
    const cellarBefore = b1.cellarVolumeM3;
    const maxLoadBefore = b1.maxFloodLoad;
    expect(cellarBefore).toBeGreaterThan(0);

    // Add a brand-new building far away mid-run -> existing cellar & state preserved, mass conserved < 1e-6.
    v2.placeBuilding(engine, {
      kind: 'place_building', buildingId: 99, cells: [[28, 28]], occupancy: 'residential', stories: 2,
    });
    const b1AfterAdd = engine.getBuildings().find((b) => b.id === b1.id)!;
    expect(b1AfterAdd.cellarVolumeM3).toBeCloseTo(cellarBefore, 9);
    expect(b1AfterAdd.maxFloodLoad).toBeCloseTo(maxLoadBefore, 9);
    const mbAdd = engine.getTelemetry().massBalance;
    expect(mbAdd.relativeError).toBeLessThan(1e-6);
    expect(computeThroughputMassError(mbAdd)).toBeLessThan(1e-6);

    // Remove building #1 with water in its cellar -> cellar released conservatively, mass conserved < 1e-6.
    expect(v2.removeBuilding(engine, b1.id)).toBe(true);
    const mbRem = engine.getTelemetry().massBalance;
    expect(mbRem.relativeError).toBeLessThan(1e-6);
    expect(computeThroughputMassError(mbRem)).toBeLessThan(1e-6);
    expect(engine.getBuildings().some((b) => b.id === 99)).toBe(true);
    engine.dispose();
  });

  it('P0-2: overlapping building click never wipes buildings or locks the editor (UI & Worker)', () => {
    const { client, runtime, events } = createInProcessPair();
    const scene = new SceneManager({ initialQuality: 'pi5', autoStartLoop: false });
    const ctrl = new SimController({ workerClient: client, renderer: scene, initialQuality: 'pi5' });
    ctrl.loadPreset('floodplain-town', { nx: 32, ny: 32, dx: 4 });
    const initialCount = ctrl.getState().v2!.buildings.length;
    expect(initialCount).toBeGreaterThanOrEqual(4);
    const occupiedCell = ctrl.getState().v2!.buildings[0]!.footprintCells[0]!;

    // 1) UI overlap guard rejects before sending and shows notice without corrupting buildings.
    ctrl.setEditorTool('place_building');
    ctrl.updateEditorConfig({ buildingFootprintSize: 1 });
    expect(ctrl.applyBrushAtCell(occupiedCell)).toBe(false);
    expect(ctrl.getState().notice?.code).toBe('building_overlap');
    expect(ctrl.getState().v2!.buildings).toHaveLength(initialCount);

    // 2) Direct raw Worker overlap command emits ERROR without clearing existing buildings.
    runtime.handleCommand({
      type: 'APPLY_BRUSH',
      brush: { kind: 'place_building', buildingId: 999, cells: [occupiedCell], occupancy: 'residential', stories: 2 },
    });
    expect(events.some((e) => e.type === 'ERROR' && e.commandType === 'APPLY_BRUSH')).toBe(true);
    expect(ctrl.getState().v2!.buildings).toHaveLength(initialCount);

    // 3) Follow-up valid building placement & removal still work cleanly!
    expect(ctrl.applyBrushAtCell([2, 2])).toBe(true);
    expect(ctrl.getState().v2!.buildings).toHaveLength(initialCount + 1);
    const addedId = ctrl.getState().v2!.buildings[ctrl.getState().v2!.buildings.length - 1]!.id;
    ctrl.removeBuilding(addedId);
    expect(ctrl.getState().v2!.buildings).toHaveLength(initialCount);
    ctrl.dispose();
  });

  it('P0-3: roundtrips all 5 defence kinds + toggle + remove across Export/Import & Reset without double excavation', () => {
    const base = createPresetScenario('floodplain-town', { nx: 32, ny: 32, dx: 4 });
    const buf = createEditableScenarioBuffer(base);

    // Apply floodwall, retention basin, afforestation, retract mobile barrier, and remove preset levee.
    applyBrushToScenarioBuffer(buf, {
      kind: 'apply_defence',
      defence: { id: 'wall-ed-1', kind: 'floodwall', heightAboveBedM: 2.0, faces: [{ axis: 'x', x: 24, y: 18 }] },
    });
    applyBrushToScenarioBuffer(buf, {
      kind: 'apply_defence',
      defence: { id: 'basin-ed-1', kind: 'retention_basin', cells: [[26, 20], [27, 20]], excavationDepthM: 1.8 },
    });
    applyBrushToScenarioBuffer(buf, {
      kind: 'apply_defence',
      defence: { id: 'forest-ed-1', kind: 'afforestation', cells: [[4, 4], [5, 4]], vegType: VEG_TYPES.CONIFEROUS_FOREST, vegAgeYears: 30 },
    });
    applyBrushToScenarioBuffer(buf, {
      kind: 'toggle_mobile_barrier', defenceId: 'town-promenade-mobile', deployed: false,
    });
    applyBrushToScenarioBuffer(buf, {
      kind: 'remove_defence', defenceId: 'town-west-levee',
    });

    const exported = materializeScenarioFromBuffer(buf, base, base.season);
    const roundtripped = deserializeScenario(serializeScenario(exported));

    const { arena: baseArena } = hydrateScenarioToArena(base);
    const baseZBasin = baseArena.z[cellIndex(32, 26, 20)]!;

    const { arena: rtArena } = hydrateScenarioToArena(roundtripped);
    const rtV2 = new V2WorkerState(rtArena, roundtripped);
    const ids = rtV2.defenceSystem.defences.map((d) => d.id).sort();
    expect(ids).toEqual(['basin-ed-1', 'forest-ed-1', 'town-promenade-mobile', 'wall-ed-1']);
    expect(rtV2.defenceSystem.byId.get('town-promenade-mobile')!.deployed).toBe(false);
    // Exact single excavation (no double excavation on roundtrip!)
    expect(rtArena.z[cellIndex(32, 26, 20)]).toBeCloseTo(baseZBasin - 1.8, 4);
    expect(rtArena.vegType[cellIndex(32, 4, 4)]).toBe(VEG_TYPES.CONIFEROUS_FOREST);

    // Also verify SimController.resetScenario() keeps editor-added defences & retracted state intact.
    const { client } = createInProcessPair();
    const scene = new SceneManager({ initialQuality: 'pi5', autoStartLoop: false });
    const ctrl = new SimController({ workerClient: client, renderer: scene, initialQuality: 'pi5' });
    ctrl.loadPreset('floodplain-town', { nx: 32, ny: 32, dx: 4 });
    ctrl.toggleMobileBarrier('town-promenade-mobile', false);
    ctrl.applyBrushCommand({
      kind: 'apply_defence',
      defence: { id: 'ctrl-basin', kind: 'retention_basin', cells: [[26, 20]], excavationDepthM: 1.5 },
    });
    ctrl.resetScenario();
    const afterResetDefs = ctrl.getState().v2!.defences;
    expect(afterResetDefs.some((d) => d.id === 'ctrl-basin')).toBe(true);
    expect(afterResetDefs.find((d) => d.id === 'town-promenade-mobile')?.deployed).toBe(false);
    ctrl.dispose();
  });

  it('P1-1 & P2-1: shared face composition preserves building & defence crests across Orders A/B and keeps terrain edits', () => {
    const cfg = createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 6 });

    // Order A: mobile barrier first, then building on same face, then retract mobile -> intact building wall stays!
    const arenaA = createSimStateArena(cfg);
    arenaA.z.fill(10);
    const defA = createDefenceSystem(arenaA);
    const sharedFace = barrierXIndex(16, 8, 8);
    applyDefence(arenaA, defA, {
      id: 'mob-a', kind: 'mobile_barrier', deployed: true, faces: [{ axis: 'x', x: 8, y: 8, crestM: 14 }],
    });
    createBuildingSystem(arenaA, [{ id: 1, footprintCells: [[8, 8]], wallHeightM: 6, floorElevationM: 10 }]);
    expect(arenaA.barrierX[sharedFace]).toBeCloseTo(16, 5);
    setMobileBarrierDeployed(arenaA, defA, 'mob-a', false);
    expect(arenaA.barrierX[sharedFace]).toBeCloseTo(16, 5);

    // Order B: building first, then floodwall on same face, then building collapses -> floodwall stays -> remove floodwall -> NO_BARRIER!
    const arenaB = createSimStateArena(cfg);
    arenaB.z.fill(10);
    const bSysB = createBuildingSystem(arenaB, [
      { id: 1, footprintCells: [[8, 8]], wallHeightM: 3, floorElevationM: 10, resilienceThreshold: 1.0, hasCellar: false },
    ]);
    const defB = createDefenceSystem(arenaB);
    applyDefence(arenaB, defB, {
      id: 'wall-b', kind: 'floodwall', faces: [{ axis: 'x', x: 8, y: 8, crestM: 14 }],
    });
    expect(arenaB.barrierX[sharedFace]).toBeCloseTo(14, 5);
    // Collapse building 1 via exterior high-momentum cell (7, 8)
    const outIdx = cellIndex(16, 7, 8);
    arenaB.h[outIdx] = 1.0; arenaB.qx[outIdx] = 3.0;
    expect(stepBuildings(arenaB, bSysB, 0.5).newlyCollapsedIds).toEqual([1]);
    expect(arenaB.barrierX[sharedFace]).toBeCloseTo(14, 5); // Floodwall preserved!
    removeDefence(arenaB, defB, 'wall-b');
    expect(arenaB.barrierX[sharedFace]).toBe(NO_BARRIER); // Collapsed wall does NOT return!

    // P2-1: Terrain brush inside retention basin is preserved across unrelated defence toggles.
    const arenaC = createSimStateArena(cfg);
    arenaC.z.fill(12);
    applySoilProfileToArena(arenaC, DEFAULT_SOIL_PROFILES.alluvialValley!.layers);
    const engineC = new SimEngine({ arena: arenaC });
    const defC = createDefenceSystem(arenaC);
    applyDefence(arenaC, defC, { id: 'basin-c', kind: 'retention_basin', cells: [[5, 5]], excavationDepthM: 2.0 });
    applyDefence(arenaC, defC, { id: 'mob-c', kind: 'mobile_barrier', deployed: true, faces: [{ axis: 'x', x: 12, y: 12, crestM: 14 }] });
    expect(arenaC.z[cellIndex(16, 5, 5)]).toBeCloseTo(10, 5);
    applyEditorBrush(engineC, { kind: 'raise_lower', centerX: 5, centerY: 5, radiusCells: 0.6, deltaM: 3.0 }, defC);
    expect(arenaC.z[cellIndex(16, 5, 5)]).toBeCloseTo(13, 5);
    setMobileBarrierDeployed(arenaC, defC, 'mob-c', false);
    expect(arenaC.z[cellIndex(16, 5, 5)]).toBeCloseTo(13, 5);
  });

  it('P1-4, P1-5, P1-6: enforces 10 cm hazard threshold, depth above floor elevation, and strict ratio bands at saturation', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 }));
    arena.z.fill(10);
    arena.landuseId.fill(VEG_TYPES.CROPLAND);
    arena.vegType.fill(VEG_TYPES.CROPLAND);
    const bSys = createBuildingSystem(arena, [
      { id: 1, footprintCells: [[8, 8]], occupancy: 'residential', stories: 2, floorElevationM: 10.2, hasCellar: false },
    ]);
    const tracker = createDamageHazardTracker(arena);

    // P1-4: 2 mm rain film across entire grid -> 0 flooded area, 0 affected buildings, €0 damage.
    arena.h.fill(0.002);
    recordDamageHazardStep(arena, tracker, 600, bSys);
    const filmAssess = assessFloodDamage(arena, bSys, tracker);
    expect(filmAssess.floodedAreaM2).toBe(0);
    expect(filmAssess.affectedBuildingCount).toBe(0);
    expect(filmAssess.totalDamageEur.median).toBe(0);

    // P1-5: 0.15 m exterior water < 0.20 m floor freeboard -> 0 m depth above floor -> €0 building damage.
    arena.h.fill(0);
    arena.h[cellIndex(16, 7, 8)] = 0.15;
    const freeboardAssess = assessFloodDamage(arena, bSys, null);
    expect(freeboardAssess.buildings[0]!.maxDepthM).toBe(0);
    expect(freeboardAssess.buildingDamageEur.median).toBe(0);

    // 0.35 m exterior water -> 0.15 m depth above floor (>= 0.10 m threshold) -> positive damage.
    arena.h[cellIndex(16, 7, 8)] = 0.35;
    const aboveAssess = assessFloodDamage(arena, bSys, null);
    expect(aboveAssess.buildings[0]!.maxDepthM).toBeCloseTo(0.15, 5);
    expect(aboveAssess.affectedBuildingCount).toBe(1);
    expect(FLOOD_HAZARD_THRESHOLD_M).toBe(0.1);

    // P1-6: Strict 0 < low < median < high on damageRatio at 6.5 m saturation and collapsed 5 m commercial.
    const satRes = evaluateBuildingDamage({ id: 1, occupancy: 'residential', footprintAreaM2: 100, stories: 2, maxDepthM: 6.5 });
    expect(satRes.damageRatio.low).toBeGreaterThan(0);
    expect(satRes.damageRatio.low).toBeLessThan(satRes.damageRatio.median);
    expect(satRes.damageRatio.median).toBeLessThan(satRes.damageRatio.high);

    const colCom = evaluateBuildingDamage({
      id: 2, occupancy: 'commercial', footprintAreaM2: 100, stories: 2, maxDepthM: 5.0, structuralState: 'collapsed',
    });
    expect(colCom.damageRatio.low).toBeLessThan(colCom.damageRatio.median);
    expect(colCom.damageRatio.median).toBeLessThan(colCom.damageRatio.high);
  });

  it('P1-3: enforces time-matched baseline, scenario-switch reset, incremental cost, and annualized vs single-event ROI', () => {
    const { client } = createInProcessPair();
    const scene = new SceneManager({ initialQuality: 'pi5', autoStartLoop: false });
    const ctrl = new SimController({ workerClient: client, renderer: scene, initialQuality: 'pi5' });
    ctrl.loadPreset('floodplain-town', { nx: 32, ny: 32, dx: 4 });

    // Step forward and capture baseline at t > 0
    ctrl.stepOnce(2.0);
    const tBase = ctrl.getState().telemetry!.simTimeSec;
    expect(tBase).toBeGreaterThan(0);
    ctrl.captureDamageBaseline();
    expect(ctrl.getState().baselineRecord?.simTimeSec).toBeCloseTo(tBase, 6);

    // Add a new defence and reset -> t = 0 < tBase -> status must be 'pending_time' (no inflated live BCR!)
    ctrl.applyBrushCommand({
      kind: 'apply_defence',
      defence: { id: 'extra-wall', kind: 'floodwall', heightAboveBedM: 2.0, faces: [{ axis: 'x', x: 25, y: 18 }] },
    });
    ctrl.resetScenario();
    expect(ctrl.getState().v2?.roiComparison?.status).toBe('pending_time');
    expect(ctrl.getState().v2?.roiComparison?.summary).toBeNull();

    // Step past tBase -> ROI becomes ready with incremental cost of ONLY 'extra-wall' & HQ100 annualization.
    let guard = 0;
    while ((ctrl.getState().telemetry?.simTimeSec ?? 0) < tBase && guard++ < 40) ctrl.stepOnce(1.0);
    const roi100 = ctrl.getState().v2?.roiComparison;
    expect(roi100?.status).toBe('ready');
    expect(roi100?.summary?.annualized).toBe(true);
    expect(roi100?.summary?.returnPeriodYears).toBe(100);
    const extraWallCost = ctrl.getState().v2!.defences.find((d) => d.id === 'extra-wall')!.npvTotalCostEur;
    expect(roi100?.incrementalCostEur).toBeCloseTo(extraWallCost, 3);

    // Switch to 'single_event' mode -> honest non-annualized comparison without 'yes'/'no' viability label.
    ctrl.setRoiReturnPeriod('single_event');
    const roiSingle = ctrl.getState().v2?.roiComparison;
    expect(roiSingle?.summary?.annualized).toBe(false);
    expect(roiSingle?.summary?.economicallyViable).toBe('single_event');

    // Direct annualized math check: HQ100 scales avoided damage by annuity(30, 0.03) / 100.
    const directRoi = evaluateDefenceDamageRoi({
      ledger: ctrl.getState().v2!.defenceLedger,
      baselineDamage: { low: 750_000, median: 1_000_000, high: 1_300_000 },
      defendedDamage: { low: 0, median: 0, high: 0 },
      returnPeriodYears: 100,
      costBasisOverrideEur: 100_000,
    });
    expect(directRoi.evaluatedBenefitEur.median).toBeCloseTo(1_000_000 * computeAnnuityFactor(30, 0.03) / 100, 4);

    // Switching to another scenario clears the baseline automatically (P1-3c).
    ctrl.loadPreset('alpine-rain-on-snow', { nx: 32, ny: 32, dx: 4 });
    expect(ctrl.getState().baselineRecord).toBeNull();
    expect(ctrl.getState().baselineDamageEur).toBeNull();
    ctrl.dispose();
  });
});
