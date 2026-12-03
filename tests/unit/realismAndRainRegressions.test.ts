import { describe, expect, it } from 'vitest';
import { SimEngine } from '../../src/core/engine/simEngine';
import { SOIL_MATERIAL_IDS } from '../../src/core/state/soilProfiles';
import { VEG_TYPES } from '../../src/core/state/vegetationSpecs';
import { CpuTsBackend } from '../../src/core/swe/stepSwe';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { createPresetScenario } from '../../src/presets/presetRegistry';
import { PRECIPITATION_LAYER_PLUGIN_ID } from '../../src/renderer/precipitationLayer';
import { SceneManager } from '../../src/renderer/sceneManager';
import {
  computeRainVisualIntensity,
  computeSnowlineElevationM,
} from '../../src/renderer/shaders/precipitationShader.glsl';
import { computeBeerLambertColor, WATER_DRY_THRESHOLD_M } from '../../src/renderer/waterMath';
import { computeGaugeHydrographMetrics } from '../../src/ui/charts/hydrographMetrics';
import { createHydrographBuffer, recordHydrographTelemetry } from '../../src/ui/charts/hydrographSeries';
import { SimController } from '../../src/ui/simController';
import { applyEditorBrush } from '../../src/worker/brushApplier';
import { type WorkerCommand, type WorkerEvent } from '../../src/worker/protocol';
import { SimWorkerClient, type WorkerPortLike } from '../../src/worker/workerClient';
import { SimWorkerRuntime } from '../../src/worker/workerRuntime';

function createWiredController() {
  const listeners = new Set<(ev: MessageEvent<WorkerEvent>) => void>();
  const runtime = new SimWorkerRuntime({
    postEvent: (ev, transfer) => {
      const msg = { data: structuredClone(ev, { transfer }) } as MessageEvent<WorkerEvent>;
      for (const l of listeners) l(msg);
    },
  });
  const port: WorkerPortLike = {
    postMessage: (cmd: WorkerCommand, transfer?: Transferable[]) => {
      const xfer = transfer ?? [];
      runtime.handleCommand(xfer.length > 0 ? structuredClone(cmd, { transfer: xfer }) : structuredClone(cmd));
    },
    addEventListener: (_t, l) => listeners.add(l),
    removeEventListener: (_t, l) => listeners.delete(l),
    terminate: () => runtime.dispose(),
  };
  const scene = new SceneManager({ initialQuality: 'pi5', autoStartLoop: false });
  const ctrl = new SimController({ workerClient: new SimWorkerClient(port), renderer: scene, initialQuality: 'pi5' });
  return { ctrl, scene, runtime };
}

function measureWater(h: Float32Array, dx: number) {
  let vol = 0;
  let wet10 = 0;
  let wet05 = 0;
  for (let i = 0; i < h.length; i++) {
    const v = h[i]!;
    vol += v;
    if (v > 0.05) wet05++;
    if (v > 0.1) wet10++;
  }
  return { volM3: vol * dx * dx, wet05, wet10 };
}

describe('Session 20.8: 3D Rain/Snow Visuals, Shallow Runoff, Urban Sealing & Preset Realism', () => {
  it('computes rain intensity, alpine snowline lapse, and drives PrecipitationLayer + storm sky via Worker frames', () => {
    expect(computeRainVisualIntensity(0)).toBe(0);
    expect(computeRainVisualIntensity(0.1)).toBe(0);
    const light = computeRainVisualIntensity(5);
    const mod = computeRainVisualIntensity(16);
    const heavy = computeRainVisualIntensity(64);
    expect(light).toBeGreaterThan(0.2);
    expect(mod).toBeGreaterThan(light);
    expect(heavy).toBeGreaterThan(mod);
    expect(heavy).toBeLessThanOrEqual(1);

    // Alpine Phase 1: +1.0 C at 1220 m -> snowline near ~1297 m (peaks snow, valley rains)
    const snowline = computeSnowlineElevationM(1.0, 1220);
    expect(snowline).toBeGreaterThan(1270);
    expect(snowline).toBeLessThan(1330);

    const { ctrl, scene } = createWiredController();
    expect(scene.scene.children).toContain(scene.precipitationLayer.group);
    ctrl.loadPreset('pi5-valley-256', { nx: 32, ny: 32, dx: 4 });

    // At t = 0 before starting, rain is 0 so sky is clear and precipitation hidden
    expect(scene.precipitationLayer.getStats().visible).toBe(false);
    expect(scene.precipitationLayer.getStats().activeStreaks).toBe(0);

    // Stepping into storm immediately renders falling rain streaks and animates when running
    ctrl.stepOnce(1.0);
    const stats = scene.precipitationLayer.getStats();
    expect(stats.visible).toBe(true);
    expect(stats.rainMmPerHr).toBeGreaterThanOrEqual(10);
    expect(stats.activeStreaks).toBeGreaterThan(400);

    const tPaused = stats.animTimeSec;
    scene.renderNow();
    expect(scene.precipitationLayer.getStats().animTimeSec).toBe(tPaused);

    scene.setSimulationRunning(true);
    scene.renderNow();
    expect(scene.precipitationLayer.getStats().animTimeSec).toBeGreaterThan(tPaused);

    // Quality tier updates streak budget cleanly
    scene.setQualityPreset('high');
    expect(scene.precipitationLayer.getStats().maxStreaks).toBe(5000);
    scene.unregisterPlugin(PRECIPITATION_LAYER_PLUGIN_ID);
    expect(scene.precipitationLayer.getStats().visible).toBe(false);
    ctrl.dispose();
  });

  it('keeps thin overland sheet runoff (5-10 mm) clearly visible in water optics while hiding dry cells', () => {
    expect(computeBeerLambertColor(0, 0).alpha).toBe(0);
    expect(computeBeerLambertColor(WATER_DRY_THRESHOLD_M, 0).alpha).toBe(0);
    expect(computeBeerLambertColor(0.005, 0.2).alpha).toBeGreaterThan(0.2);
    expect(computeBeerLambertColor(0.01, 0.2).alpha).toBeGreaterThan(0.3);
    expect(computeBeerLambertColor(0.5, 0.5).alpha).toBeGreaterThan(0.8);
  });

  it('seals topsoil when painting URBAN landuse, unseals when painting FOREST, persists across Reset/Export, and produces visible urban runoff', { timeout: 15_000 }, () => {
    const scen = createPresetScenario('pi5-valley-256', { nx: 48, ny: 48, dx: 8 });
    const { arena } = hydrateScenarioToArena(scen);
    const engine = new SimEngine({
      arena, boundaries: scen.boundaries, gauges: scen.gauges,
      hyetograph: scen.hyetograph, season: scen.season,
      backend: new CpuTsBackend(), syncVegetationOnInit: false,
    });

    const urbanIdx = 38 * 48 + 24;
    const forestIdx = 38 * 48 + 12;
    const uRes = applyEditorBrush(engine, {
      kind: 'paint_landuse', centerX: 24, centerY: 38, radiusCells: 5,
      landuseId: VEG_TYPES.URBAN, vegType: VEG_TYPES.URBAN, vegAgeYears: 0,
    });
    expect(uRes.massResetNeeded).toBe(true);
    expect(arena.layerMatId[urbanIdx]).toBe(SOIL_MATERIAL_IDS.URBAN_SEALED);
    expect(arena.layerKs[urbanIdx]).toBe(0);

    applyEditorBrush(engine, {
      kind: 'paint_landuse', centerX: 12, centerY: 38, radiusCells: 5,
      landuseId: VEG_TYPES.DECIDUOUS_FOREST, vegType: VEG_TYPES.DECIDUOUS_FOREST, vegAgeYears: 35,
    });
    engine.resetMassLedger();

    // Advance 900 s (Tutorial Module 2 duration): sealed urban patch develops clear fast sheet runoff vs. forest
    engine.advance(900);
    expect(engine.getTelemetry().massBalance.relativeError).toBeLessThan(1e-6);
    const hUrban = arena.h[urbanIdx]!;
    const hForest = arena.h[forestIdx]!;
    const qUrban = Math.hypot(arena.qx[urbanIdx]!, arena.qy[urbanIdx]!);
    const qForest = Math.hypot(arena.qx[forestIdx]!, arena.qy[forestIdx]!);
    expect(hUrban).toBeGreaterThan(0.003);
    expect(computeBeerLambertColor(hUrban, 0.3).alpha).toBeGreaterThan(0.2);
    expect(hUrban).toBeGreaterThan(hForest * 2.5);
    expect(qUrban).toBeGreaterThan(qForest * 5);

    // Unsealing urban back to forest restores permeable loam topsoil
    const unsealRes = applyEditorBrush(engine, {
      kind: 'paint_landuse', centerX: 24, centerY: 38, radiusCells: 5,
      landuseId: VEG_TYPES.DECIDUOUS_FOREST, vegType: VEG_TYPES.DECIDUOUS_FOREST, vegAgeYears: 20,
    });
    expect(unsealRes.massResetNeeded).toBe(true);
    expect(arena.layerMatId[urbanIdx]).toBe(SOIL_MATERIAL_IDS.LOAM);
    expect(arena.layerKs[urbanIdx]!).toBeGreaterThan(0);
    engine.dispose();

    // Verify Reset & Export/Import preserve urban topsoil sealing through SimController
    const { ctrl } = createWiredController();
    ctrl.loadPreset('pi5-valley-256', { nx: 32, ny: 32, dx: 4 });
    ctrl.setEditorTool('paint_landuse');
    ctrl.updateEditorConfig({ radiusCells: 4, vegType: VEG_TYPES.URBAN, vegAgeYears: 0 });
    expect(ctrl.applyBrushAtCell([16, 24])).toBe(true);
    const exported = ctrl.exportScenarioJson(false);
    expect(exported).not.toBeNull();
    const { arena: rehydrated } = hydrateScenarioToArena(exported!.scenario);
    expect(rehydrated.layerMatId[24 * 32 + 16]).toBe(SOIL_MATERIAL_IDS.URBAN_SEALED);
    expect(rehydrated.layerKs[24 * 32 + 16]).toBe(0);
    ctrl.dispose();
  });

  it('pi5-valley-256: zero initial shrinkage on Start, rising phase reached promptly for Tutorial basics.5, and clear floodplain overflow', { timeout: 20_000 }, () => {
    const scen = createPresetScenario('pi5-valley-256', { nx: 48, ny: 48, dx: 10 });
    const { arena } = hydrateScenarioToArena(scen);
    const engine = new SimEngine({
      arena, boundaries: scen.boundaries, gauges: scen.gauges,
      hyetograph: scen.hyetograph, season: scen.season,
      backend: new CpuTsBackend(), syncVegetationOnInit: false,
    });
    const m0 = measureWater(arena.h, 10);
    let hydro = recordHydrographTelemetry(createHydrographBuffer(240, scen.hyetograph), engine.getTelemetry(0));
    let minVolFirst600 = m0.volM3;
    let firstRisingAfter120: number | null = null;

    for (let t = 10; t <= 1800; t += 10) {
      engine.advance(10);
      const tel = engine.getTelemetry(0);
      hydro = recordHydrographTelemetry(hydro, tel);
      const cur = measureWater(arena.h, 10);
      if (t <= 600 && cur.volM3 < minVolFirst600) minVolFirst600 = cur.volM3;
      if (t >= 120 && firstRisingAfter120 === null) {
        const gm = computeGaugeHydrographMetrics(hydro, scen.gauges[0]!.id);
        if (gm.phase === 'rising' || gm.phase === 'peak') firstRisingAfter120 = t;
      }
    }

    const mPeak = measureWater(arena.h, 10);
    expect(minVolFirst600).toBeGreaterThanOrEqual(m0.volM3 * 0.96);
    expect(firstRisingAfter120).not.toBeNull();
    expect(firstRisingAfter120!).toBeLessThanOrEqual(360);
    expect(mPeak.wet10).toBeGreaterThanOrEqual(m0.wet10 * 3);
    expect(engine.getTelemetry().massBalance.relativeError).toBeLessThan(1e-6);
    engine.dispose();
  });

  it('floodplain-levee & forest-vs-urban & steep-gorge: genuine spillway overflow, true urban>forest peak without drainage spike, and check-dam overtopping', { timeout: 25_000 }, () => {
    // 1. floodplain-levee: positive spillway discharge into the retention polder & no initial shrinkage
    const leveeScen = createPresetScenario('floodplain-levee', { nx: 48, ny: 48, dx: 10 });
    const { arena: leveeArena } = hydrateScenarioToArena(leveeScen);
    const leveeEng = new SimEngine({
      arena: leveeArena, boundaries: leveeScen.boundaries, gauges: leveeScen.gauges,
      hyetograph: leveeScen.hyetograph, season: leveeScen.season,
      backend: new CpuTsBackend(), syncVegetationOnInit: false,
    });
    const leveeVol0 = measureWater(leveeArena.h, 10).volM3;
    let maxPolderSpill = 0;
    for (let t = 60; t <= 1800; t += 60) {
      leveeEng.advance(60);
      const sp = leveeEng.getTelemetry(0).gauges.find((g) => g.id === 'gauge_polder_spill')?.dischargeM3s ?? 0;
      if (sp > maxPolderSpill) maxPolderSpill = sp;
    }
    expect(measureWater(leveeArena.h, 10).volM3).toBeGreaterThan(leveeVol0 * 4);
    expect(maxPolderSpill).toBeGreaterThan(3.0);
    expect(leveeEng.getTelemetry().massBalance.relativeError).toBeLessThan(1e-6);
    leveeEng.dispose();

    // 2. forest-vs-urban: starts dry (zero fake drainage spike), urban peaks higher & earlier than forest
    const twinScen = createPresetScenario('forest-vs-urban', { nx: 48, ny: 48, dx: 10 });
    const { arena: twinArena } = hydrateScenarioToArena(twinScen);
    expect(measureWater(twinArena.h, 10).volM3).toBe(0);
    const twinEng = new SimEngine({
      arena: twinArena, boundaries: twinScen.boundaries, gauges: twinScen.gauges,
      hyetograph: twinScen.hyetograph, season: twinScen.season,
      backend: new CpuTsBackend(), syncVegetationOnInit: false,
    });
    twinEng.advance(1800);
    const fStats = twinEng.getGaugeStats().find((g) => g.id === 'gauge_forest_outlet')!;
    const uStats = twinEng.getGaugeStats().find((g) => g.id === 'gauge_urban_outlet')!;
    expect(uStats.peakDischargeM3s).toBeGreaterThan(fStats.peakDischargeM3s * 1.4);
    expect(uStats.timeToPeakSec).toBeLessThan(fStats.timeToPeakSec);
    expect(twinEng.getTelemetry().massBalance.relativeError).toBeLessThan(1e-6);
    twinEng.dispose();

    // 3. steep-gorge: visible channel growth without shrinkage & strong check-dam overtopping
    const gorgeScen = createPresetScenario('steep-gorge', { nx: 48, ny: 48, dx: 10 });
    const { arena: gorgeArena } = hydrateScenarioToArena(gorgeScen);
    const gorgeM0 = measureWater(gorgeArena.h, 10);
    const gorgeEng = new SimEngine({
      arena: gorgeArena, boundaries: gorgeScen.boundaries, gauges: gorgeScen.gauges,
      hyetograph: gorgeScen.hyetograph, season: gorgeScen.season,
      backend: new CpuTsBackend(), syncVegetationOnInit: false,
    });
    gorgeEng.advance(900);
    const gorgeM1 = measureWater(gorgeArena.h, 10);
    const fanStats = gorgeEng.getGaugeStats().find((g) => g.id === 'gauge_fan_outlet')!;
    expect(gorgeM1.wet05).toBeGreaterThan(gorgeM0.wet05 * 1.8);
    expect(fanStats.peakDischargeM3s).toBeGreaterThan(20);
    expect(gorgeEng.getTelemetry().massBalance.relativeError).toBeLessThan(1e-6);
    gorgeEng.dispose();
  });
});
