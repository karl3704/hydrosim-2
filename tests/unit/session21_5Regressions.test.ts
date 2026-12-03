import { describe, expect, it } from 'vitest';
import { computeColumnProfile } from '../../src/core/inspect/columnProfile';
import {
  computeBedrockDepth,
  computeCellRootZoneSaturation,
  computeGroundwaterDepth,
  computeRootZoneSaturation,
  evaluateCellGroundwater,
} from '../../src/core/inspect/derivedFields';
import { createGridConfig, createSimStateArena } from '../../src/core/state/arena';
import { applySoilProfileToArena, SOIL_MATERIAL_IDS } from '../../src/core/state/soilProfiles';
import { deMap } from '../../src/i18n/deMap';
import { enMap } from '../../src/i18n/enMap';
import { createTranslator } from '../../src/i18n/i18n';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { createPresetScenario, PRESET_IDS } from '../../src/presets/presetRegistry';
import { hasShallowBedrockCell } from '../../src/renderer/flowFieldPackers';
import { FlowFieldTextures } from '../../src/renderer/flowFieldTextures';
import {
  classifyWaterwayStage,
  SOIL_MOISTURE_STAGES,
  SUBSURFACE_GW_STAGES,
} from '../../src/renderer/mapLayers';
import { SceneManager } from '../../src/renderer/sceneManager';
import { WATER_SUBSTRATE_AND_LAYERS_GLSL } from '../../src/renderer/shaders/waterDetailChunk.glsl';
import { buildColumnViewModel } from '../../src/ui/inspector/columnViewModel';
import { formatHoverProbeLines } from '../../src/ui/inspector/hoverProbeFormat';
import { SimController } from '../../src/ui/simController';
import { buildInitialChannelMask, WORKER_CHANNEL_FRINGE_DEPTH_M } from '../../src/worker/channelMaskPacker';
import { FrameBufferPool, packRenderFrame } from '../../src/worker/framePacker';
import { type ColumnRect, type WorkerCommand, type WorkerEvent } from '../../src/worker/protocol';
import { SimWorkerClient, type WorkerPortLike } from '../../src/worker/workerClient';
import { SimWorkerRuntime } from '../../src/worker/workerRuntime';

function relLuminance([r, g, b]: readonly [number, number, number]): number {
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  const la = relLuminance(a);
  const lb = relLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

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

describe('Session 21.5: Review #9 Fixes (Tooltip, Stale Selection, Wet Fringe, Bedrock Legend, Outline, Wet Area & Kernel Parity)', () => {
  it('1. P1-1 & Nits: two-line HoverProbe puts active layer value on line 1, labels Topsoil/Oberboden, and unifies Layer 4 naming', () => {
    const tDe = createTranslator('de');
    const tEn = createTranslator('en');
    const worstSample = {
      cellX: 80, cellY: 80, elevationM: 12,
      waterDepthM: 0.24, velXMs: 0.35, velYMs: 0.35, speedMs: 0.49,
      surfaceMoisture: 0.76, channelMask: 0, landuseId: 3, topSoilMaterialId: 5,
      overlayScalar: 0.88, bedrockDepthM: 0.6,
    };

    // Layer 3 (soilMoisture): line 1 = Root zone / Wurzelraum
    const soilDe = formatHoverProbeLines(worstSample, 'soilMoisture', 'de', tDe);
    const soilEn = formatHoverProbeLines(worstSample, 'soilMoisture', 'en', tEn);
    expect(soilDe.primary).toContain('Wurzelraum 88 %');
    expect(soilDe.secondary).toContain('24 cm Wasser');
    expect(soilEn.primary).toContain('Root zone 88%');
    expect(soilEn.secondary).toContain('24 cm water');
    expect(soilDe.primary.length).toBeLessThanOrEqual(45);
    expect(soilDe.secondary!.length).toBeLessThanOrEqual(52);

    // Layer 4 (subsurface): line 1 = Groundwater + shallow Rock
    const subDe = formatHoverProbeLines({ ...worstSample, overlayScalar: 0.9 }, 'subsurface', 'de', tDe);
    const subEn = formatHoverProbeLines({ ...worstSample, overlayScalar: 0.9 }, 'subsurface', 'en', tEn);
    expect(subDe.primary).toContain('Grundwasser 0,9 m');
    expect(subDe.primary).toContain('Fels ab 0,6 m');
    expect(subEn.primary).toContain('Groundwater 0.9 m');
    expect(subEn.primary).toContain('Rock at 0.6 m');
    expect(subDe.primary.length).toBeLessThanOrEqual(45);
    expect(subEn.primary.length).toBeLessThanOrEqual(45);

    // Realistic/Waterways: line 1 = water/flow, line 2 = honest Topsoil/Oberboden
    const realDe = formatHoverProbeLines(worstSample, 'realistic', 'de', tDe);
    const realEn = formatHoverProbeLines(worstSample, 'realistic', 'en', tEn);
    expect(realDe.primary).toContain('24 cm Wasser');
    expect(realDe.secondary).toContain('Oberboden 76 %');
    expect(realEn.secondary).toContain('Topsoil 76%');

    // Unified Layer 4 switcher & legend naming
    expect(deMap['map.layer.subsurface']).toBe(deMap['map.legend.subsurfaceTitle']);
    expect(enMap['map.layer.subsurface']).toBe(enMap['map.legend.subsurfaceTitle']);
  });

  it('2. P2-1: clears GPU selection outline when switching presets and preserves it on same-scenario reset', () => {
    let portEmit: ((ev: WorkerEvent, t: Transferable[]) => void) | null = null;
    const runtime = new SimWorkerRuntime({ postEvent: (ev, t) => portEmit?.(ev, t) });
    const port = createInProcessPort(runtime);
    portEmit = port.emit;

    const scene = new SceneManager({ initialQuality: 'pi5', autoStartLoop: false });
    const selectionHistory: Array<ColumnRect | null> = [];
    const origSetSel = scene.setSelectionRect.bind(scene);
    scene.setSelectionRect = (rect: ColumnRect | null) => {
      selectionHistory.push(rect);
      origSetSel(rect);
    };

    const controller = new SimController({
      workerClient: new SimWorkerClient(port),
      renderer: scene,
      initialQuality: 'pi5',
    });

    controller.loadPreset('pi5-valley-256', { nx: 32, ny: 32, dx: 4 });
    controller.setInspectionRect({ x0: 4, y0: 4, x1: 12, y1: 12 });
    expect(controller.getState().inspectionRect).toEqual({ x0: 4, y0: 4, x1: 12, y1: 12 });
    expect(selectionHistory[selectionHistory.length - 1]).toEqual({ x0: 4, y0: 4, x1: 12, y1: 12 });

    // Switching to another preset MUST call renderer.setSelectionRect(null) and clear state
    selectionHistory.length = 0;
    controller.loadPreset('floodplain-levee', { nx: 32, ny: 32, dx: 4 });
    expect(controller.getState().inspectionRect).toBeNull();
    expect(controller.getState().inspection).toBeNull();
    expect(selectionHistory).toContain(null);
    expect(selectionHistory[selectionHistory.length - 1]).toBeNull();

    // Selecting on new preset then Reset keeps the selection outline cleanly
    controller.setInspectionRect({ x0: 6, y0: 6, x1: 8, y1: 8 });
    selectionHistory.length = 0;
    controller.resetScenario();
    expect(controller.getState().inspectionRect).toEqual({ x0: 6, y0: 6, x1: 8, y1: 8 });
    expect(selectionHistory[selectionHistory.length - 1]).toEqual({ x0: 6, y0: 6, x1: 8, y1: 8 });
    controller.dispose();
  });

  it('3. P2-2: channelMask captures all river-connected wet fringe cells (> 1 mm) at t = 0 without absorbing isolated puddles', () => {
    const scen = createPresetScenario('pi5-valley-256');
    const { arena } = hydrateScenarioToArena(scen);
    const mask = buildInitialChannelMask(arena, scen.id);

    // Every wet cell (> 1 mm) at t = 0 in pi5-valley-256 is connected to the river -> all must be in mask
    let wetFringeTotal = 0;
    let wetFringeMissed = 0;
    for (let i = 0; i < arena.cellCount; i++) {
      const h = arena.h[i]!;
      if (h > WORKER_CHANNEL_FRINGE_DEPTH_M) {
        wetFringeTotal++;
        if (mask[i] === 0) wetFringeMissed++;
        // Verify river edge never classifies as pondedRain at t = 0
        expect(classifyWaterwayStage(h, 0, mask[i]! / 255)).toBe('riverChannel');
      }
    }
    expect(wetFringeTotal).toBeGreaterThan(2800);
    expect(wetFringeMissed).toBe(0);

    // Disconnected puddle (> 1 mm, <= 5 cm) separated by dry ground stays outside channelMask
    const cfg = createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 });
    const synth = createSimStateArena(cfg);
    for (let x = 0; x < 16; x++) {
      synth.h[7 * 16 + x] = 0.25; // river center
      synth.h[6 * 16 + x] = 0.02; // connected shallow bank fringe
    }
    synth.h[13 * 16 + 8] = 0.025; // isolated off-channel puddle
    const sMask = buildInitialChannelMask(synth);
    expect(sMask[6 * 16 + 5]).toBe(255);
    expect(sMask[13 * 16 + 8]).toBe(0);
  });

  it('4. P2-3 & P2-4: dynamic shallow-bedrock legend flag (false in all 6 presets, true when < 1 m) & >= 3:1 outline contrast', () => {
    for (const presetId of PRESET_IDS) {
      const { arena } = hydrateScenarioToArena(createPresetScenario(presetId, { nx: 64, ny: 64, dx: 8 }));
      const br = computeBedrockDepth(arena, new Float32Array(arena.cellCount));
      expect(hasShallowBedrockCell(br), `${presetId} shallow bedrock`).toBe(false);
    }

    // Synthetic arena with bedrock at 0.6 m -> FlowFieldTextures reports hasShallowBedrock() === true
    const cfg = createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 });
    const shallowArena = createSimStateArena(cfg);
    applySoilProfileToArena(shallowArena, [
      { materialId: SOIL_MATERIAL_IDS.LOAM, thicknessM: 0.25 },
      { materialId: SOIL_MATERIAL_IDS.SANDY_LOAM, thicknessM: 0.35 },
      { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 1.0 },
      { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 1.0 },
      { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 1.0 },
    ]);
    const brField = computeBedrockDepth(shallowArena, new Float32Array(shallowArena.cellCount));
    expect(hasShallowBedrockCell(brField)).toBe(true);

    const ff = new FlowFieldTextures();
    const pool = new FrameBufferPool(cfg, 2, 1);
    const frame = packRenderFrame(shallowArena, pool.acquire()!, {
      loadEpoch: 1, simTimeSec: 0, terrainRevision: 1, includeTerrain: true, bedrockDepthM: brField,
    });
    ff.updateFromFrame(frame);
    expect(ff.hasShallowBedrock()).toBe(true);
    ff.dispose();

    // P2-4: Two-tone surface-water outline (#f4f1ea halo + #0b2447 core) achieves >= 3:1 contrast on ALL soil/gw ramp steps
    const haloRgb: readonly [number, number, number] = [0.957, 0.945, 0.918];
    const coreRgb: readonly [number, number, number] = [0.043, 0.141, 0.278];
    for (const stage of [...SOIL_MOISTURE_STAGES, ...SUBSURFACE_GW_STAGES]) {
      const best = Math.max(contrastRatio(haloRgb, stage.rgb), contrastRatio(coreRgb, stage.rgb));
      expect(best, `contrast on ${stage.hex}`).toBeGreaterThanOrEqual(3.0);
    }
    expect(WATER_SUBSTRATE_AND_LAYERS_GLSL).toContain('0.957, 0.945, 0.918');
  });

  it('5. P2-6 & P2-7.2: partial-wet area reports wet fraction + max depth/speed & shared cell/field kernels match identically', () => {
    const cfg = createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 });
    const arena = createSimStateArena(cfg);
    applySoilProfileToArena(arena, [
      { materialId: SOIL_MATERIAL_IDS.LOAM, thicknessM: 0.3, initialSaturation: 0.6 },
      { materialId: SOIL_MATERIAL_IDS.SANDY_LOAM, thicknessM: 0.5, initialSaturation: 0.5 },
      { materialId: SOIL_MATERIAL_IDS.SAND, thicknessM: 0.7, initialSaturation: 0.5 },
      { materialId: SOIL_MATERIAL_IDS.GRAVEL, thicknessM: 1.5, initialSaturation: 1.0 },
      { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 2.0, initialSaturation: 1.0 },
    ]);
    // 10x10 area (0..9, 0..9): top 3 rows (30 cells = 30%) wet flowing river, 70 cells dry
    for (let y = 0; y < 3; y++) {
      for (let x = 0; x < 10; x++) {
        const i = y * 16 + x;
        arena.h[i] = 0.25;
        arena.qx[i] = 0.125; // vx = 0.5 m/s
      }
    }
    const snap = computeColumnProfile(arena, { x0: 0, y0: 0, x1: 9, y1: 9 });
    expect(snap.surface.wetFraction).toBeCloseTo(0.3, 4);
    expect(snap.surface.wetWaterDepthM?.max).toBeCloseTo(0.25, 4);
    expect(snap.surface.wetSpeedMs?.max).toBeCloseTo(0.5, 3);

    const vmDe = buildColumnViewModel(snap, 2, 'de', createTranslator('de'));
    const vmEn = buildColumnViewModel(snap, 2, 'en', createTranslator('en'));
    const waterDe = vmDe.summaryRows.find((r) => r.id === 'surfaceWater')!.value;
    const waterEn = vmEn.summaryRows.find((r) => r.id === 'surfaceWater')!.value;
    expect(waterDe).toContain('30 % nass');
    expect(waterDe).toContain('25 cm');
    expect(waterDe).toContain('0,50 m/s');
    expect(waterEn).toContain('30% wet');
    expect(waterEn).toContain('25 cm');

    // P2-7.2: Field === Cell kernel parity across pi5-valley-256
    const { arena: valley } = hydrateScenarioToArena(createPresetScenario('pi5-valley-256', { nx: 64, ny: 64, dx: 8 }));
    const rootField = computeRootZoneSaturation(valley, new Float32Array(valley.cellCount));
    const gwField = computeGroundwaterDepth(valley, new Float32Array(valley.cellCount));
    for (let i = 0; i < valley.cellCount; i += 17) {
      expect(rootField[i]).toBeCloseTo(computeCellRootZoneSaturation(valley, i), 5);
      expect(gwField[i]).toBeCloseTo(evaluateCellGroundwater(valley, i).depthM, 5);
    }
  });
});
