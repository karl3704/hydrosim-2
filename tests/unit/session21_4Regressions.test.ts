import { describe, expect, it } from 'vitest';
import { computeColumnProfile, createColumnProfileScratch } from '../../src/core/inspect/columnProfile';
import { computeBedrockDepth, computeGroundwaterDepth, computeRootZoneSaturation, evaluateCellGroundwater } from '../../src/core/inspect/derivedFields';
import { NO_DEPTH_SENTINEL } from '../../src/core/inspect/columnTypes';
import { createGridConfig, createSimStateArena, layerIndex } from '../../src/core/state/arena';
import { applySoilProfileToArena, applySoilProfileToCell, SOIL_MATERIAL_IDS } from '../../src/core/state/soilProfiles';
import { VEG_TYPES } from '../../src/core/state/vegetationSpecs';
import { deCore } from '../../src/i18n/deCore';
import { createTranslator } from '../../src/i18n/i18n';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { createPresetScenario } from '../../src/presets/presetRegistry';
import { MAP_LAYER_MODES, sampleSoilMoistureColor, sampleSubsurfaceGwColor } from '../../src/renderer/mapLayers';
import { SceneManager } from '../../src/renderer/sceneManager';
import { OVERLAY_LAYER_GLSL_CHUNK } from '../../src/renderer/shaders/overlayChunk.glsl';
import { buildHydrographGeometry } from '../../src/ui/charts/hydrographGeometry';
import { createHydrographBuffer, recordHydrographTelemetry } from '../../src/ui/charts/hydrographSeries';
import { buildColumnViewModel, formatHoverProbeText } from '../../src/ui/inspector/columnViewModel';
import { SimController } from '../../src/ui/simController';
import { collectFrameTransferables, FrameBufferPool, packRenderFrame, stripOneShotTerrainBuffers } from '../../src/worker/framePacker';
import { type RenderFrameTransfer, type WorkerCommand, type WorkerEvent } from '../../src/worker/protocol';
import { SimWorkerClient, type WorkerPortLike } from '../../src/worker/workerClient';
import { SimWorkerRuntime } from '../../src/worker/workerRuntime';

function createInProcessPort(runtime: SimWorkerRuntime) {
  const listeners = new Set<(ev: MessageEvent<WorkerEvent>) => void>();
  const port: WorkerPortLike = {
    postMessage(message: WorkerCommand, transfer?: Transferable[]) {
      runtime.handleCommand(structuredClone(message, transfer ? { transfer } : undefined));
    },
    addEventListener(_t, fn) { listeners.add(fn); },
    removeEventListener(_t, fn) { listeners.delete(fn); },
    terminate() { runtime.dispose(); listeners.clear(); },
  };
  return Object.assign(port, {
    emit(ev: WorkerEvent, transfer: Transferable[]) {
      const delivered = structuredClone(ev, { transfer });
      for (const l of listeners) l({ data: delivered } as MessageEvent<WorkerEvent>);
    },
  });
}

describe('Session 21.4: Soil Layers, Column Inspector, HoverProbe & P2 Polish', () => {
  it('1. Core inspection: single-cell exactness, 4-cell aggregate, groundwater (phreatic/perched/dry), bedrock & scratch reuse', () => {
    const cfg = createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 });
    const arena = createSimStateArena(cfg);
    applySoilProfileToArena(arena, [
      { materialId: SOIL_MATERIAL_IDS.LOAM, thicknessM: 0.3, initialSaturation: 0.5 },
      { materialId: SOIL_MATERIAL_IDS.SANDY_LOAM, thicknessM: 0.5, initialSaturation: 0.4 },
      { materialId: SOIL_MATERIAL_IDS.SAND, thicknessM: 0.7, initialSaturation: 0.4 },
      { materialId: SOIL_MATERIAL_IDS.GRAVEL, thicknessM: 1.5, initialSaturation: 0.4 },
      { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 2.0, initialSaturation: 0.5 },
    ]);

    const cDry = 1 * 16 + 1; // (1,1): unsaturated, bedrock at 3.0 m
    arena.z[cDry] = 12.5; arena.h[cDry] = 0.2; arena.qx[cDry] = 0.08; arena.qy[cDry] = 0;
    arena.landuseId[cDry] = VEG_TYPES.GRASS; arena.cumInfil[cDry] = 0.015;

    const scratch = createColumnProfileScratch();
    const { matCounts: matRef, luCounts: luRef } = scratch;
    const single = computeColumnProfile(arena, { x0: 1, y0: 1, x1: 1, y1: 1 }, scratch);
    expect(scratch.matCounts).toBe(matRef);
    expect(scratch.luCounts).toBe(luRef);
    expect(single.cellCount).toBe(1);
    expect(single.areaM2).toBe(4);
    expect(single.surface.elevationM.mean).toBeCloseTo(12.5, 4);
    expect(single.surface.waterDepthM.mean).toBeCloseTo(0.2, 4);
    expect(single.surface.speedMs.mean).toBeCloseTo(0.4, 3);
    expect(single.groundwaterDepthM).toBeNull();
    expect(single.perchedFraction).toBe(0);
    expect(single.bedrockDepthM?.mean).toBeCloseTo(3.0, 4);
    expect(single.layers.length).toBe(5);
    expect(single.layers[0]!.dominantMaterialId).toBe(SOIL_MATERIAL_IDS.LOAM);
    expect(single.layers[4]!.topDepthM.mean).toBeCloseTo(3.0, 4);
    expect(single.infiltrationRateMmPerHr.mean).toBeGreaterThan(0);

    // (2,1): phreatic table at 1.5 m (layers 3 & 4 saturated, layer 2 at field capacity)
    const cPhreatic = 1 * 16 + 2;
    arena.z[cPhreatic] = 14.5;
    arena.layerTheta[layerIndex(arena.cellCount, 2, cPhreatic)] = 0.091;
    arena.layerTheta[layerIndex(arena.cellCount, 3, cPhreatic)] = arena.layerPorosity[layerIndex(arena.cellCount, 3, cPhreatic)]!;
    arena.layerTheta[layerIndex(arena.cellCount, 4, cPhreatic)] = arena.layerPorosity[layerIndex(arena.cellCount, 4, cPhreatic)]!;
    expect(evaluateCellGroundwater(arena, cPhreatic)).toEqual({ depthM: expect.closeTo(1.5, 3), perched: false });

    // (1,2): perched saturation in layer 1 (0.3 m) over unsaturated layer 2
    const cPerched = 2 * 16 + 1;
    arena.z[cPerched] = 16.0;
    arena.layerTheta[layerIndex(arena.cellCount, 1, cPerched)] = arena.layerPorosity[layerIndex(arena.cellCount, 1, cPerched)]!;
    expect(evaluateCellGroundwater(arena, cPerched)).toEqual({ depthM: expect.closeTo(0.3, 3), perched: true });

    // (2,2): CLAY topsoil, no bedrock layer
    const cNoRock = 2 * 16 + 2;
    arena.z[cNoRock] = 18.0;
    applySoilProfileToCell(arena, cNoRock, [
      { materialId: SOIL_MATERIAL_IDS.CLAY, thicknessM: 0.3, initialSaturation: 0.9 },
      { materialId: SOIL_MATERIAL_IDS.CLAY, thicknessM: 0.5, initialSaturation: 0.4 },
      { materialId: SOIL_MATERIAL_IDS.SAND, thicknessM: 0.7, initialSaturation: 0.4 },
      { materialId: SOIL_MATERIAL_IDS.GRAVEL, thicknessM: 1.5, initialSaturation: 0.4 },
      { materialId: SOIL_MATERIAL_IDS.FRACTURED_ROCK, thicknessM: 2.0, initialSaturation: 0.4 },
    ]);

    const agg = computeColumnProfile(arena, { x0: 1, y0: 1, x1: 2, y1: 2 }, scratch);
    expect(agg.cellCount).toBe(4);
    expect(agg.areaM2).toBe(16);
    expect(agg.surface.elevationM).toEqual({ mean: expect.closeTo(15.25, 4), min: expect.closeTo(12.5, 4), max: expect.closeTo(18.0, 4) });
    expect(agg.layers[0]!.dominantMaterialId).toBe(SOIL_MATERIAL_IDS.LOAM);
    expect(agg.layers[0]!.dominantFraction).toBeCloseTo(0.75, 4);
    expect(agg.layers[0]!.saturation.max).toBeGreaterThan(agg.layers[0]!.saturation.min);
    expect(agg.groundwaterDepthM?.min).toBeCloseTo(0.3, 3);
    expect(agg.groundwaterDepthM?.max).toBeCloseTo(1.5, 3);
    expect(agg.perchedFraction).toBeCloseTo(0.25, 4);
    expect(agg.bedrockDepthM?.mean).toBeCloseTo(3.0, 4);

    const gwField = computeGroundwaterDepth(arena, new Float32Array(arena.cellCount));
    const brField = computeBedrockDepth(arena, new Float32Array(arena.cellCount));
    expect(gwField[cDry]).toBe(NO_DEPTH_SENTINEL);
    expect(gwField[cPhreatic]).toBeCloseTo(1.5, 3);
    expect(gwField[cPerched]).toBeCloseTo(0.3, 3);
    expect(brField[cDry]).toBeCloseTo(3.0, 3);
    expect(brField[cNoRock]).toBe(NO_DEPTH_SENTINEL);
  });

  it('2. Derived fields performance: 256² × 6 layers runs < 3 ms in Node', () => {
    const { arena } = hydrateScenarioToArena(createPresetScenario('pi5-valley-256'));
    const outRoot = new Float32Array(arena.cellCount);
    const outGw = new Float32Array(arena.cellCount);
    const outBr = new Float32Array(arena.cellCount);
    for (let i = 0; i < 3; i++) {
      computeRootZoneSaturation(arena, outRoot);
      computeGroundwaterDepth(arena, outGw);
      computeBedrockDepth(arena, outBr);
    }
    const bench = (fn: () => void): number => {
      const samples: number[] = [];
      for (let i = 0; i < 7; i++) {
        const t0 = performance.now();
        fn();
        samples.push(performance.now() - t0);
      }
      samples.sort((a, b) => a - b);
      return samples[Math.floor(samples.length / 2)]!;
    };
    expect(bench(() => computeRootZoneSaturation(arena, outRoot))).toBeLessThan(3.0);
    expect(bench(() => computeGroundwaterDepth(arena, outGw))).toBeLessThan(3.0);
    expect(bench(() => computeBedrockDepth(arena, outBr))).toBeLessThan(3.0);
  });

  it('3. Worker protocol: overlayScalar only in soilMoisture/subsurface, pooled ping-pong, one-shot bedrockDepthM & <= 4 Hz throttle', () => {
    const scen = createPresetScenario('pi5-valley-256', { nx: 32, ny: 32, dx: 4 });
    let clockMs = 1000;
    const events: WorkerEvent[] = [];
    const frames: RenderFrameTransfer[] = [];
    const runtime = new SimWorkerRuntime({
      nowMs: () => clockMs,
      postEvent: (ev, transfer) => {
        const delivered = structuredClone(ev, { transfer });
        events.push(delivered);
        if (delivered.type === 'FRAME') frames.push(delivered.frame);
      },
    });
    const returnLatest = (): void => {
      const last = frames[frames.length - 1];
      if (!last) return;
      const clean = stripOneShotTerrainBuffers(last);
      runtime.handleCommand(structuredClone({ type: 'RETURN_FRAME_BUFFER', buffers: clean }, { transfer: collectFrameTransferables(clean) }));
    };

    runtime.handleCommand({ type: 'LOAD_SCENARIO', scenario: scen });
    expect(frames[0]!.overlayScalar).toBeUndefined();
    expect(frames[0]!.bedrockDepthM).toBeUndefined();
    returnLatest();

    runtime.handleCommand({ type: 'SET_MAP_LAYER', mode: 'waterways' });
    expect(frames[frames.length - 1]!.overlayScalar).toBeUndefined();
    returnLatest();

    runtime.handleCommand({ type: 'SET_MAP_LAYER', mode: 'soilMoisture' });
    expect(frames[frames.length - 1]!.overlayKind).toBe('rootZoneSaturation');
    expect(frames[frames.length - 1]!.overlayScalar?.length).toBe(1024);
    expect(frames[frames.length - 1]!.bedrockDepthM).toBeUndefined();
    returnLatest();

    for (let i = 0; i < 4; i++) {
      clockMs += 50;
      runtime.handleCommand({ type: 'STEP_ONCE', dtMaxSec: 0.5 });
      expect(frames[frames.length - 1]!.overlayKind).toBe('rootZoneSaturation');
      returnLatest();
    }
    expect(runtime.getPoolStats()!.allocatedOverlayCount).toBeLessThanOrEqual(2);

    runtime.handleCommand({ type: 'SET_MAP_LAYER', mode: 'subsurface' });
    expect(frames[frames.length - 1]!.overlayKind).toBe('groundwaterDepthM');
    expect(frames[frames.length - 1]!.bedrockDepthM?.length).toBe(1024);
    returnLatest();

    runtime.handleCommand({ type: 'STEP_ONCE', dtMaxSec: 0.5 });
    expect(frames[frames.length - 1]!.bedrockDepthM).toBeUndefined();
    returnLatest();

    events.length = 0;
    runtime.handleCommand({ type: 'SET_INSPECTION', rect: { x0: 5, y0: 5, x1: 14, y1: 14 } });
    const imm = events.find((e) => (e.type === 'TELEMETRY' || e.type === 'FRAME') && e.inspection);
    expect(imm && 'inspection' in imm ? imm.inspection?.cellCount : 0).toBe(100);

    runtime.handleCommand({ type: 'SET_RUN_STATE', running: true, speedMultiplier: 1 });
    events.length = 0;
    for (let i = 0; i < 5; i++) { clockMs += 40; runtime.tick(); returnLatest(); }
    expect(events.filter((e) => (e.type === 'FRAME' || e.type === 'TELEMETRY') && e.inspection !== undefined).length).toBe(0);

    clockMs += 100; runtime.tick(); returnLatest();
    expect(events.filter((e) => (e.type === 'FRAME' || e.type === 'TELEMETRY') && e.inspection !== undefined).length).toBe(1);

    events.length = 0;
    runtime.handleCommand({ type: 'SET_INSPECTION', rect: null });
    const cleared = events.find((e) => e.type === 'TELEMETRY');
    expect(cleared && cleared.type === 'TELEMETRY' ? cleared.inspection : undefined).toBeNull();
    runtime.dispose();
  });

  it('4. Renderer & SceneManager: 4 map layers, sampleSurface(x,y), tree dimming & overlayChunk helpers', () => {
    expect(MAP_LAYER_MODES).toEqual(['realistic', 'waterways', 'soilMoisture', 'subsurface']);
    expect(sampleSoilMoistureColor(0.95)[0]).toBeLessThan(sampleSoilMoistureColor(0.1)[0]);
    expect(sampleSubsurfaceGwColor(0.2)[1]).toBeLessThan(sampleSubsurfaceGwColor(3.5)[1]);
    for (const fn of ['sampleSoilMoistureRamp', 'sampleSubsurfaceDepthRamp', 'shadeSoilMoistureOverlay', 'shadeSubsurfaceOverlay', 'applySelectionRectHighlight']) {
      expect(OVERLAY_LAYER_GLSL_CHUNK).toContain(fn);
    }

    const manager = new SceneManager({ initialQuality: 'pi5', autoStartLoop: false });
    const { arena } = hydrateScenarioToArena(createPresetScenario('pi5-valley-256', { nx: 32, ny: 32, dx: 4 }));
    arena.h[10 * 32 + 12] = 0.12; arena.qx[10 * 32 + 12] = 0.048;
    const pool = new FrameBufferPool(arena.config, 2, 1);
    manager.applyFrame(packRenderFrame(arena, pool.acquire()!, {
      loadEpoch: 1, simTimeSec: 0, terrainRevision: 1, includeTerrain: true,
      overlayKind: 'rootZoneSaturation', overlayBuffer: pool.acquireOverlay(),
      fillOverlay: (out) => computeRootZoneSaturation(arena, out),
    }));
    const probe = manager.sampleSurface(12, 10);
    expect(probe?.waterDepthM).toBeCloseTo(0.12, 3);
    expect(probe?.speedMs).toBeCloseTo(0.4, 2);
    expect(probe?.overlayScalar).toBeGreaterThan(0);
    expect(manager.sampleSurface(-1, 0)).toBeNull();

    manager.setMapLayerMode('soilMoisture');
    const canopy = manager.instancedLayers.getMesh('deciduousCanopies')!.material as { opacity: number };
    expect(canopy.opacity).toBeCloseTo(0.35, 3);
    manager.setMapLayerMode('subsurface');
    expect(canopy.opacity).toBeCloseTo(0.35, 3);
    manager.setMapLayerMode('realistic');
    expect(canopy.opacity).toBeCloseTo(1.0, 3);
    manager.dispose();
  });

  it('5. UI ViewModel EN/DE, HoverProbe, SimController inspection & P2 hydrograph/DE fixes', () => {
    const { arena } = hydrateScenarioToArena(createPresetScenario('pi5-valley-256', { nx: 32, ny: 32, dx: 2 }));
    arena.h[16 * 32 + 16] = 0.12; arena.qx[16 * 32 + 16] = 0.048;
    const snapArea = computeColumnProfile(arena, { x0: 10, y0: 10, x1: 19, y1: 19 });
    expect(snapArea.cellCount).toBe(100);
    expect(snapArea.areaM2).toBe(400);

    const tDe = createTranslator('de');
    const tEn = createTranslator('en');
    const vmDe = buildColumnViewModel(snapArea, 2, 'de', tDe);
    const vmEn = buildColumnViewModel(snapArea, 2, 'en', tEn);
    expect(vmDe.title).toContain('100 Zellen');
    expect(vmDe.title).toContain('400 m²');
    expect(vmEn.title).toContain('100 cells');
    expect(vmEn.title).toContain('400 m²');
    expect(vmDe.summaryRows.length).toBe(4);

    const probeDe = formatHoverProbeText(
      { cellX: 16, cellY: 16, elevationM: 12, waterDepthM: 0.12, velXMs: 0.4, velYMs: 0, speedMs: 0.4, surfaceMoisture: 0.78, channelMask: 0, landuseId: 2, topSoilMaterialId: 4, overlayScalar: 0.78, bedrockDepthM: 5 },
      'realistic', 'de', tDe,
    );
    expect(probeDe).toContain('12 cm Wasser');
    expect(probeDe).toContain('Ost');
    expect(probeDe).toContain('78 %');

    let portEmit: ((ev: WorkerEvent, t: Transferable[]) => void) | null = null;
    const runtime = new SimWorkerRuntime({ postEvent: (ev, t) => portEmit?.(ev, t) });
    const port = createInProcessPort(runtime);
    portEmit = port.emit;
    const controller = new SimController({
      workerClient: new SimWorkerClient(port),
      renderer: new SceneManager({ initialQuality: 'pi5', autoStartLoop: false }),
      initialQuality: 'pi5',
    });
    controller.loadPreset('pi5-valley-256', { nx: 32, ny: 32, dx: 4 });
    controller.setMapLayer('soilMoisture');
    expect(controller.getState().mapLayer).toBe('soilMoisture');
    controller.setInspectionRect({ x0: 4, y0: 4, x1: 4, y1: 4 });
    expect(controller.getState().inspection?.cellCount).toBe(1);
    controller.setInspectionRect(null);
    expect(controller.getState().inspection).toBeNull();
    controller.dispose();

    expect(deCore['hydro.expand']).not.toBe(deCore['hydro.title']);

    let hBuf = createHydrographBuffer();
    const specs = [
      { id: 'river', labelKey: 'gauge.riverDownstream', cellsA: [0, 0] as const, cellsB: [0, 1] as const },
      { id: 'polder', labelKey: 'gauge.polderSpill', cellsA: [1, 0] as const, cellsB: [1, 1] as const },
    ];
    for (const [tSec, qR, qP] of [[0, 10, 0], [600, 180, 4.2]] as const) {
      hBuf = recordHydrographTelemetry(hBuf, {
        simTimeSec: tSec, dtSweSec: 0.2, rainMmPerHr: 10, totalOutflowM3s: qR, stepMs: 4,
        gauges: [{ id: 'river', dischargeM3s: qR, maxDepthM: 1.5 }, { id: 'polder', dischargeM3s: qP, maxDepthM: 0.1 }],
        massBalance: { initialStorageM3: 100, currentStorageM3: 100, cumRainM3: 0, cumInflowM3: 0, cumOutflowM3: 0, cumEtM3: 0, relativeError: 0 },
      });
    }
    const geom = buildHydrographGeometry(hBuf, specs, 'polder', null);
    expect(geom.qAxisMax).toBeLessThan(10);
    expect(geom.series.find((s) => s.id === 'river')!.clippedAbove).toBe(true);
    expect(geom.series.find((s) => s.id === 'polder')!.clippedAbove).toBe(false);
  });
});
