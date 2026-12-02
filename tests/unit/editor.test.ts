import { describe, expect, it } from 'vitest';
import { createGridConfig, NO_BARRIER } from '../../src/core/state/arena';
import { SOIL_MATERIAL_IDS } from '../../src/core/state/soilProfiles';
import { VEG_TYPES } from '../../src/core/state/vegetationSpecs';
import { serializeScenario } from '../../src/io/scenarioCodec';
import { createPresetScenario } from '../../src/presets/presetRegistry';
import { decodeFloat32Base64, decodeUint8Rle } from '../../src/io/rasterEncoding';
import { SceneManager } from '../../src/renderer/sceneManager';
import {
  buildBrushCommandsForCell,
  interpolateStrokeCells,
  nextCustomGaugeNumber,
} from '../../src/ui/editor/brushCommands';
import {
  applyBrushToScenarioBuffer,
  createEditableScenarioBuffer,
} from '../../src/ui/editor/scenarioSync';
import {
  adaptSoilLayersToCount,
  buildSoilPresetLayers,
  createDefaultEditorConfig,
  getToolPreviewRadius,
} from '../../src/ui/editor/editorTypes';
import { buildHyetographPreset } from '../../src/ui/editor/hyetographPresets';
import { SimController } from '../../src/ui/simController';
import { type WorkerCommand, type WorkerEvent } from '../../src/worker/protocol';
import { SimWorkerClient, type WorkerPortLike } from '../../src/worker/workerClient';
import { SimWorkerRuntime } from '../../src/worker/workerRuntime';

function createInProcessWorkerPair(): { client: SimWorkerClient; runtime: SimWorkerRuntime } {
  const listeners = new Set<(ev: MessageEvent<WorkerEvent>) => void>();
  const runtime = new SimWorkerRuntime({
    postEvent: (event, transfer) => {
      const delivered = structuredClone(event, { transfer });
      const msgEv = { data: delivered } as MessageEvent<WorkerEvent>;
      for (const listener of listeners) listener(msgEv);
    },
  });
  const port: WorkerPortLike = {
    postMessage: (command: WorkerCommand, transfer?: Transferable[]) => {
      const xfer = transfer ?? [];
      const delivered = xfer.length > 0 ? structuredClone(command, { transfer: xfer }) : structuredClone(command);
      runtime.handleCommand(delivered);
    },
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
    terminate: () => runtime.dispose(),
  };
  return { client: new SimWorkerClient(port), runtime };
}

describe('Editor brush command builders & 5-10 layer soil adaptation', () => {
  it('adapts soil presets cleanly across 5, 6, 8, and 10 soil layers', () => {
    for (const nLayers of [5, 6, 8, 10]) {
      const layers = buildSoilPresetLayers('clayHillslope', nLayers);
      expect(layers.length).toBe(nLayers);
      expect(layers[0]!.materialId).toBe(SOIL_MATERIAL_IDS.SILT_LOAM);
      expect(layers[nLayers - 1]!.materialId).toBe(SOIL_MATERIAL_IDS.BEDROCK);
      const adapted = adaptSoilLayersToCount(layers, 7);
      expect(adapted.length).toBe(7);
    }
  });

  it('builds typed EditorBrushCommands for every tool including raise invert, 2-click gauge, source edge & barrier erase', () => {
    const grid = createGridConfig({ nx: 32, ny: 32, dx: 4, nLayers: 8 });
    const elev = new Float32Array(grid.nx * grid.ny).fill(10);
    const baseCfg = createDefaultEditorConfig(8);

    // Raise & Alt-invert lower
    const raiseRes = buildBrushCommandsForCell({
      grid, config: { ...baseCfg, activeTool: 'raise_lower', deltaM: 1.5, raiseLowerMode: 'raise' },
      cell: [12, 14], existingGaugeCount: 0,
    });
    expect(raiseRes.commands[0]).toEqual({ kind: 'raise_lower', centerX: 12, centerY: 14, radiusCells: 6, deltaM: 1.5 });

    const invertRes = buildBrushCommandsForCell({
      grid, config: { ...baseCfg, activeTool: 'raise_lower', deltaM: 1.5, raiseLowerMode: 'raise' },
      cell: [12, 14], existingGaugeCount: 0, invert: true,
    });
    expect(invertRes.commands[0]).toEqual({ kind: 'raise_lower', centerX: 12, centerY: 14, radiusCells: 6, deltaM: -1.5 });

    // Place source snaps automatically to nearest edge (W when x=2)
    const srcRes = buildBrushCommandsForCell({
      grid, config: { ...baseCfg, activeTool: 'place_source', sourceSide: 'auto', sourceType: 'inflow', sourceSpanCells: 6, sourceValue: 18 },
      cell: [2, 16], elevation: elev, existingGaugeCount: 0,
    });
    expect(srcRes.commands[0]).toEqual({
      kind: 'place_source',
      boundary: { side: 'W', rangeStart: 14, rangeEnd: 19, type: 'inflow', series: [{ tSec: 0, value: 18 }] },
    });

    // Place gauge: 1st click sets pending start, 2nd click emits gauge
    const g1 = buildBrushCommandsForCell({
      grid, config: { ...baseCfg, activeTool: 'place_gauge', gaugeLabel: 'Bridge' },
      cell: [10, 6], existingGaugeCount: 2,
    });
    expect(g1.commands.length).toBe(0);
    expect(g1.nextGaugePendingStart).toEqual([10, 6]);

    const g2 = buildBrushCommandsForCell({
      grid, config: { ...baseCfg, activeTool: 'place_gauge', gaugeLabel: 'Bridge', gaugePendingStart: g1.nextGaugePendingStart },
      cell: [10, 18], existingGaugeCount: 2,
    });
    expect(g2.nextGaugePendingStart).toBeNull();
    expect(g2.commands[0]).toEqual({
      kind: 'place_gauge',
      gauge: { id: 'custom-gauge-3', labelKey: 'Bridge', cellsA: [10, 6], cellsB: [10, 18] },
    });

    // Draw barrier computes absolute crestM = bedZ + barrierHeightM and supports erase (-Infinity)
    const barRes = buildBrushCommandsForCell({
      grid, config: { ...baseCfg, activeTool: 'draw_barrier', barrierHeightM: 2.5 },
      cell: [15, 10], prevCell: [12, 10], elevation: elev, existingGaugeCount: 0,
    });
    expect(barRes.commands.length).toBe(4);
    expect(barRes.commands[0]).toEqual({ kind: 'draw_barrier', axis: 'y', x: 12, y: 11, crestM: 12.5 });

    const eraseRes = buildBrushCommandsForCell({
      grid, config: { ...baseCfg, activeTool: 'draw_barrier', barrierErase: true },
      cell: [15, 10], prevCell: null, elevation: elev, existingGaugeCount: 0,
    });
    expect(eraseRes.commands[0]).toEqual({ kind: 'draw_barrier', axis: 'x', x: 16, y: 10, crestM: NO_BARRIER });

    expect(interpolateStrokeCells([0, 0], [10, 0], 2).length).toBe(5);
    expect(getToolPreviewRadius({ ...baseCfg, activeTool: 'carve_river', radiusCells: 9 })).toBe(9);
    expect(getToolPreviewRadius({ ...baseCfg, activeTool: 'place_gauge', radiusCells: 9 })).toBe(0.5);
  });
});

describe('SimController 3D Editor & Storm Hyetograph end-to-end integration', () => {
  it('syncs terrain, 8-layer soil, vegetation trees, gauges, barriers, inflow sources & multi-day storms to Worker, InstancedLayers & JSON export', () => {
    const { client } = createInProcessWorkerPair();
    const sceneManager = new SceneManager({ initialQuality: 'balanced', autoStartLoop: false });
    const controller = new SimController({ workerClient: client, renderer: sceneManager, initialQuality: 'balanced' });

    // Import an 8-layer scenario so we explicitly verify >6-layer (5-10L) soil brush support end-to-end
    const basePreset = createPresetScenario('pi5-valley-256', { nx: 32, ny: 32, dx: 4 });
    const eightLayerScenario = {
      ...basePreset,
      grid: { ...basePreset.grid, nLayers: 8 },
      soilTemplates: buildSoilPresetLayers('alluvialValley', 8),
      soilProfiles: undefined,
      rasters: { ...basePreset.rasters, soilProfileIndexRle: undefined },
    };
    expect(controller.importScenarioJson(serializeScenario(eightLayerScenario, false))).not.toBeNull();
    expect(controller.getState().editor.soilLayers.length).toBe(8);
    const rev0 = controller.getState().terrainRevision;
    const baseTrees = sceneManager.instancedLayers.getStats().treeCount;
    const baseGaugePosts = sceneManager.instancedLayers.getStats().gaugePostCount;

    // 1. Raise terrain + carve river + smooth -> increments terrainRevision and persists in JSON
    controller.setEditorTool('raise_lower');
    controller.updateEditorConfig({ radiusCells: 4, deltaM: 3.0, raiseLowerMode: 'raise' });
    expect(controller.applyBrushAtCell([16, 16])).toBe(true);
    expect(controller.getState().terrainRevision).toBeGreaterThan(rev0);

    controller.setEditorTool('carve_river');
    controller.updateEditorConfig({ radiusCells: 3, carveDepthM: 1.2 });
    expect(controller.applyBrushAtCell([10, 16])).toBe(true);

    controller.setEditorTool('smooth');
    controller.updateEditorConfig({ radiusCells: 3, smoothStrength: 0.5 });
    expect(controller.applyBrushAtCell([16, 16])).toBe(true);

    // 2. Paint 8-layer urban sealed soil column -> mass balance stays healthy (< 1e-6)
    controller.setEditorTool('paint_soil');
    controller.applyEditorSoilPreset('urbanCatchment');
    controller.setEditorSoilLayer(0, { materialId: SOIL_MATERIAL_IDS.URBAN_SEALED, thicknessM: 0.2, initialSaturation: 0.1 });
    expect(controller.applyBrushAtCell([8, 8])).toBe(true);
    expect(controller.getState().telemetry!.massBalance.relativeError).toBeLessThan(1e-6);

    // 3. Paint mature coniferous forest -> immediately updates InstancedLayers 3D tree count
    controller.setEditorTool('paint_landuse');
    controller.updateEditorConfig({ radiusCells: 8, vegType: VEG_TYPES.CONIFEROUS_FOREST, vegAgeYears: 45 });
    expect(controller.applyBrushAtCell([16, 16])).toBe(true);
    expect(sceneManager.instancedLayers.getStats().treeCount).toBeGreaterThan(baseTrees);

    // 4. Place new virtual gauge (2-click) -> updates InstancedLayers posts & Worker telemetry
    controller.setEditorTool('place_gauge');
    controller.updateEditorConfig({ gaugeLabel: 'New Bridge Gauge' });
    expect(controller.applyBrushAtCell([20, 8])).toBe(true);
    expect(controller.getState().editor.gaugePendingStart).toEqual([20, 8]);
    expect(controller.applyBrushAtCell([20, 24])).toBe(true);
    expect(controller.getState().editor.gaugePendingStart).toBeNull();
    expect(controller.getState().activeScenario!.gauges.some((g) => g.labelKey === 'New Bridge Gauge')).toBe(true);
    expect(controller.getState().telemetry!.gauges.some((g) => g.id === 'custom-gauge-3')).toBe(true);
    expect(sceneManager.instancedLayers.getStats().gaugePostCount).toBeGreaterThan(baseGaugePosts);

    // 5. Draw levee barrier -> immediately updates InstancedLayers levees & scenario export
    controller.setEditorTool('draw_barrier');
    controller.updateEditorConfig({ barrierKind: 'levee', barrierHeightM: 2.5, barrierErase: false });
    expect(controller.applyBrushAtCell([14, 20], { prevCell: [10, 20] })).toBe(true);
    expect(sceneManager.instancedLayers.getStats().leveeCount).toBeGreaterThanOrEqual(5);
    expect(controller.getState().barrierCount).toBeGreaterThanOrEqual(5);

    // 6. Place inflow boundary source on West edge -> drives positive inflow on step with < 1e-6 error
    controller.setEditorTool('place_source');
    controller.updateEditorConfig({ sourceSide: 'W', sourceType: 'inflow', sourceSpanCells: 6, sourceValue: 25 });
    expect(controller.applyBrushAtCell([0, 16])).toBe(true);
    expect(controller.getState().boundaryCount).toBeGreaterThan(1);

    // 7. Apply 3-Day Double Storm hyetograph -> telemetry rain rate updates immediately even while paused!
    const doubleStorm = buildHyetographPreset('three_day_double');
    controller.setHyetograph(doubleStorm);
    expect(controller.getState().telemetry!.rainMmPerHr).toBe(16);

    // Step simulation and verify mass conservation (< 1e-6) + inflow + rain active
    for (let i = 0; i < 6; i++) controller.stepOnce(1.0);
    const tAfter = controller.getState().telemetry!;
    expect(tAfter.massBalance.cumRainM3).toBeGreaterThan(0);
    expect(tAfter.massBalance.cumInflowM3).toBeGreaterThan(0);
    expect(tAfter.massBalance.relativeError).toBeLessThan(1e-6);

    // 8. Export JSON -> re-import preserves terrain, soil profiles, forest, gauge, barriers, inflow & storm
    const exported = controller.exportScenarioJson(true);
    expect(exported).not.toBeNull();
    const sc = exported!.scenario;
    expect(sc.provenance?.manualEditsApplied).toBe(true);
    expect(sc.gauges.some((g) => g.labelKey === 'New Bridge Gauge')).toBe(true);
    expect((sc.rasters.barriersY?.length ?? 0)).toBeGreaterThanOrEqual(5);
    expect(sc.soilProfiles?.length).toBeGreaterThanOrEqual(1);
    expect(sc.hyetograph.segments.length).toBe(doubleStorm.segments.length);
    const exportedVeg = decodeUint8Rle(sc.rasters.vegTypeRle!, 32 * 32, 'vegTypeRle');
    expect(exportedVeg[16 * 32 + 16]).toBe(VEG_TYPES.CONIFEROUS_FOREST);
    const exportedElev = decodeFloat32Base64(sc.rasters.elevationB64, 32 * 32, 'elevationB64');
    expect(exportedElev.length).toBe(32 * 32);

    // Reset preserves manual edits while resetting simTimeSec to 0
    controller.resetScenario();
    expect(controller.getState().telemetry!.simTimeSec).toBe(0);
    expect(controller.getState().activeScenario!.gauges.some((g) => g.labelKey === 'New Bridge Gauge')).toBe(true);
    expect(sceneManager.instancedLayers.getStats().leveeCount).toBeGreaterThanOrEqual(5);

    // Re-import exported JSON into fresh state
    const reimported = controller.importScenarioJson(exported!.json);
    expect(reimported).not.toBeNull();
    expect(controller.getState().hyetograph.segments.length).toBe(doubleStorm.segments.length);
    expect(controller.getState().telemetry!.massBalance.relativeError).toBeLessThan(1e-6);

    // Invalid hyetograph surfaces localized error notice cleanly without crashing
    controller.setHyetograph({ segments: [{ durationSec: -10, intensityMmPerHr: 5, tempC: 15 }] });
    expect(controller.getState().notice?.kind).toBe('error');
    expect(controller.getState().notice?.code).toBe('hyetograph_error');

    controller.dispose();
  });

  it('prevents gauge ID collisions, rolls back failed Worker gauge placements, preserves barrier axes/crests, and guards >255 soil profiles', () => {
    // P2-3: Unique gauge IDs (max suffix + 1) and i18n default labelKey
    expect(nextCustomGaugeNumber(['custom-gauge-2'], 1)).toBe(3);
    expect(nextCustomGaugeNumber(['gauge_a', 'custom-gauge-7', 'custom-gauge-3'], 3)).toBe(8);

    const grid = createGridConfig({ nx: 32, ny: 32, dx: 4, nLayers: 6 });
    const defaultLabelGauge = buildBrushCommandsForCell({
      grid,
      config: { ...createDefaultEditorConfig(6), activeTool: 'place_gauge', gaugeLabel: '', gaugePendingStart: [6, 6] },
      cell: [6, 12],
      existingGaugeCount: 1,
      existingGaugeIds: ['custom-gauge-2'],
    });
    expect(defaultLabelGauge.commands[0]).toEqual({
      kind: 'place_gauge',
      gauge: { id: 'custom-gauge-3', labelKey: 'gauge.customDefault', cellsA: [6, 6], cellsB: [6, 12] },
    });

    // P2-3: Worker compiles before mutating gauges; UI rolls back on ERROR so subsequent edits & export succeed
    const { client } = createInProcessWorkerPair();
    const sceneManager = new SceneManager({ initialQuality: 'pi5', autoStartLoop: false });
    const controller = new SimController({ workerClient: client, renderer: sceneManager, initialQuality: 'pi5' });
    controller.loadPreset('pi5-valley-256', { nx: 32, ny: 32, dx: 4 });
    const initialGaugeCount = controller.getState().activeScenario!.gauges.length;
    const dupId = controller.getState().activeScenario!.gauges[0]!.id;

    controller.applyBrushCommand({
      kind: 'place_gauge',
      gauge: { id: dupId, labelKey: 'Dup Gauge', cellsA: [8, 8], cellsB: [8, 12] },
    });
    expect(controller.getState().notice?.code).toBe('worker_error');
    expect(controller.getState().activeScenario!.gauges.length).toBe(initialGaugeCount);

    // Next valid gauge placement succeeds cleanly (Worker list was NOT poisoned!)
    controller.applyBrushCommand({
      kind: 'place_gauge',
      gauge: { id: 'custom-gauge-9', labelKey: 'Brücke Nord', cellsA: [12, 8], cellsB: [12, 16] },
    });
    expect(controller.getState().activeScenario!.gauges.length).toBe(initialGaugeCount + 1);
    expect(controller.exportScenarioJson(false)).not.toBeNull();

    // P2-5: X-face levee and Y-face floodwall on the SAME (x, y) coordinate roundtrip losslessly with exact crestM
    controller.applyBrushCommand({ kind: 'draw_barrier', axis: 'x', x: 10, y: 10, crestM: 14.5 }, 'levee');
    controller.applyBrushCommand({ kind: 'draw_barrier', axis: 'y', x: 10, y: 10, crestM: 16.25 }, 'floodwall');
    const exp = controller.exportScenarioJson(false);
    expect(exp).not.toBeNull();
    const defs = exp!.scenario.v2Data?.defences ?? [];
    const leveeDef = defs.find((d) => d.kind === 'levee');
    const wallDef = defs.find((d) => d.kind === 'floodwall');
    expect(leveeDef?.faces).toContainEqual({ axis: 'x', x: 10, y: 10, crestM: 14.5 });
    expect(wallDef?.faces).toContainEqual({ axis: 'y', x: 10, y: 10, crestM: 16.25 });

    const rebuf = createEditableScenarioBuffer(exp!.scenario);
    expect(rebuf.barriers.get('x:10:10')).toEqual({ axis: 'x', x: 10, y: 10, crestM: 14.5, kind: 'levee' });
    expect(rebuf.barriers.get('y:10:10')).toEqual({ axis: 'y', x: 10, y: 10, crestM: 16.25, kind: 'floodwall' });

    // P2-5: Soil profile overflow > 255 throws RangeError instead of silently overwriting profile 255
    const baseLayers = rebuf.soilTemplates;
    while (rebuf.soilProfiles.length < 255) {
      const k = rebuf.soilProfiles.length + 1;
      rebuf.soilProfiles.push(baseLayers.map((l, idx) => (idx === 0 ? { ...l, thicknessM: 0.1 + k * 0.01 } : { ...l })));
    }
    expect(() =>
      applyBrushToScenarioBuffer(rebuf, {
        kind: 'paint_soil',
        centerX: 4,
        centerY: 4,
        radiusCells: 1,
        layers: baseLayers.map((l, idx) => (idx === 0 ? { ...l, thicknessM: 9.99 } : { ...l })),
      }),
    ).toThrow(RangeError);

    controller.dispose();
  });
});
