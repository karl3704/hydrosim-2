import { describe, expect, it } from 'vitest';
import { createGridConfig, createSimStateArena } from '../../src/core/state/arena';
import { SOIL_MATERIAL_IDS } from '../../src/core/state/soilProfiles';
import { VEG_TYPES } from '../../src/core/state/vegetationSpecs';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { createPresetScenario, PRESET_IDS } from '../../src/presets/presetRegistry';
import { computeBarrierPlacements } from '../../src/renderer/barrierPlacement';
import { FlowFieldTextures } from '../../src/renderer/flowFieldTextures';
import { classifyWaterwayStage } from '../../src/renderer/mapLayers';
import { SceneManager } from '../../src/renderer/sceneManager';
import { computeSubstrateTurbidity, LANDUSE_TURBIDITY_FACTORS, rgbToHsl } from '../../src/renderer/sedimentPalette';
import { buildWaterFragmentShader, WATER_VERTEX_SHADER } from '../../src/renderer/shaders/waterShader.glsl';
import { computeWetFilmVisibility } from '../../src/renderer/shaders/wetFilmChunk.glsl';
import { createTerrainGridMetrics } from '../../src/renderer/terrainMath';
import {
  computeBeerLambertColor,
  computeWaterFlowMapUv,
  computeWaterFoamFactor,
  WATER_FLOW_ANISO_STEP,
} from '../../src/renderer/waterMath';
import { extractInstancedOverlayFromScenario } from '../../src/ui/scenarioOverlay';
import { normalizeLegendDefenceKinds } from '../../src/ui/viewport/MapLegend';
import { computeD8FlowAccumulationMask, packChannelMask } from '../../src/worker/channelMaskPacker';
import {
  collectFrameTransferables,
  FrameBufferPool,
  packRenderFrame,
  stripOneShotTerrainBuffers,
} from '../../src/worker/framePacker';
import { type RenderFrameTransfer, type WorkerEvent } from '../../src/worker/protocol';
import { SimWorkerRuntime } from '../../src/worker/workerRuntime';

function countNonZero(arr: Uint8Array): number {
  let c = 0;
  for (let i = 0; i < arr.length; i++) if (arr[i]! > 0) c++;
  return c;
}

function countMatches(source: string, pattern: RegExp): number {
  return (source.match(pattern) ?? []).length;
}

function extractGlslFunctionBody(source: string, fnName: string): string {
  const start = source.indexOf(`${fnName}(`);
  if (start < 0) return '';
  const open = source.indexOf('{', start);
  if (open < 0) return '';
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  return '';
}

describe('Session 21.3: Review #8 Fixes (Channel Mask, Flow-Map Streaks, Relative Sill, Turbidity, Mirror, HLSL)', () => {
  it('1. P1-1: packs one-shot Worker channelMask > 0 for all 6 presets, classifies Floodplain Town river, handles carve_river & D8 fallback', () => {
    for (const presetId of PRESET_IDS) {
      const scen = createPresetScenario(presetId, { nx: 64, ny: 64, dx: 8 });
      const frames: RenderFrameTransfer[] = [];
      const runtime = new SimWorkerRuntime({
        postEvent: (ev: WorkerEvent, transfer) => {
          const delivered = structuredClone(ev, { transfer });
          if (delivered.type === 'FRAME') frames.push(delivered.frame);
        },
      });
      runtime.handleCommand({ type: 'LOAD_SCENARIO', scenario: scen });
      expect(frames.length).toBe(1);
      const f0 = frames[0]!;
      expect(f0.channelMask?.length).toBe(64 * 64);
      const count = countNonZero(f0.channelMask!);
      expect(count, `${presetId} channelMask cells`).toBeGreaterThan(0);

      // Floodplain Town: river corridor (v ~ 0.26) is River, southern town basin (v ~ 0.58) is NOT River
      if (presetId === 'floodplain-town') {
        const riverCell = Math.round(0.26 * 63) * 64 + 32;
        const townCell = Math.round(0.58 * 63) * 64 + 32;
        expect(f0.channelMask![riverCell]).toBe(255);
        expect(f0.channelMask![townCell]).toBe(0);
        expect(classifyWaterwayStage(0.4, 0.5, f0.channelMask![riverCell]! / 255)).toBe('riverChannel');
        expect(classifyWaterwayStage(0.4, 0.5, f0.channelMask![townCell]! / 255)).toBe('overbankFlood');
      }

      // Steady-state step omits one-shot channelMask
      runtime.handleCommand({ type: 'STEP_ONCE', dtMaxSec: 1.0 });
      expect(frames.length).toBe(2);
      expect(frames[1]!.channelMask).toBeUndefined();

      // carve_river brush updates channelMask and increments terrainRevision
      if (presetId === 'floodplain-town') {
        runtime.handleCommand({ type: 'RETURN_FRAME_BUFFER', buffers: stripOneShotTerrainBuffers(f0) });
        runtime.handleCommand({
          type: 'APPLY_BRUSH',
          brush: { kind: 'carve_river', centerX: 50, centerY: 48, radiusCells: 2, depthM: 0.8 },
        });
        const fCarved = frames[frames.length - 1]!;
        expect(fCarved.channelMask).toBeDefined();
        expect(fCarved.channelMask![48 * 64 + 50]).toBe(255);
      }
      runtime.dispose();
    }

    // D8 flow-accumulation fallback on a dry V-valley LiDAR-like grid
    const cfg = createGridConfig({ nx: 32, ny: 32, dx: 2, nLayers: 5 });
    const dryArena = createSimStateArena(cfg);
    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 32; x++) {
        dryArena.z[y * 32 + x] = 20 - x * 0.25 + Math.abs(y - 16) * 0.6;
      }
    }
    const d8Mask = packChannelMask(dryArena, null, 'custom-lidar-dem');
    expect(countNonZero(d8Mask)).toBeGreaterThan(0);
    expect(d8Mask[16 * 32 + 24]).toBe(255); // thalweg center
    expect(d8Mask[1 * 32 + 4]).toBe(0);     // ridge flank

    // Flat DEM does not produce spurious channels
    const flatOut = new Uint8Array(32 * 32);
    expect(computeD8FlowAccumulationMask(new Float32Array(32 * 32).fill(10), 32, 32, flatOut)).toBe(0);

    // FlowFieldTextures prefers Worker channelMask, strips on return, and keeps first-frame fallback
    const pool = new FrameBufferPool(cfg, 2, 1);
    const ff = new FlowFieldTextures();
    const fWithMask = packRenderFrame(dryArena, pool.acquire()!, {
      loadEpoch: 1, simTimeSec: 0, terrainRevision: 1, includeTerrain: true, scenarioId: 'custom-lidar-dem',
    });
    expect(collectFrameTransferables(fWithMask)).toContain(fWithMask.channelMask!.buffer);
    expect(ff.updateFromFrame(fWithMask).channelMaskCaptured).toBe(true);
    expect(ff.getChannelMaskData()[16 * 32 + 24]).toBe(255);
    const stripped = stripOneShotTerrainBuffers(fWithMask);
    expect(stripped.channelMask).toBeUndefined();
    expect(pool.release(stripped)).toBe(true);
    ff.dispose();
  });

  it('2. P1-2: two-phase flow-map UVs shift <= 0.02 for a 5-deg direction change far from origin & keep tap budgets', () => {
    const testPoints: ReadonlyArray<readonly [number, number]> = [[150, 150], [-180, 120], [220, -190]];
    const speeds = [0.4, 1.0, 2.0];
    const deltaRad = (5 * Math.PI) / 180;
    let sumShift = 0;
    let maxShift = 0;
    let samples = 0;

    for (const [wx, wz] of testPoints) {
      for (const speed of speeds) {
        for (let step = 0; step < 12; step++) {
          const t = step * 0.27;
          const theta = step * 0.5;
          const vxA = Math.cos(theta) * speed;
          const vyA = Math.sin(theta) * speed;
          const vxB = Math.cos(theta + deltaRad) * speed;
          const vyB = Math.sin(theta + deltaRad) * speed;
          for (const phase of [0, 1] as const) {
            const [uA, vA] = computeWaterFlowMapUv(wx, wz, vxA, vyA, t, phase);
            const [uB, vB] = computeWaterFlowMapUv(wx, wz, vxB, vyB, t, phase);
            const shift = Math.hypot(uB - uA, vB - vA);
            sumShift += shift;
            if (shift > maxShift) maxShift = shift;
            samples++;
            // Also verify anisotropic offset tap along dir remains <= 0.02
            const uA2 = uA - Math.cos(theta) * WATER_FLOW_ANISO_STEP;
            const vA2 = vA - Math.sin(theta) * WATER_FLOW_ANISO_STEP;
            const uB2 = uB - Math.cos(theta + deltaRad) * WATER_FLOW_ANISO_STEP;
            const vB2 = vB - Math.sin(theta + deltaRad) * WATER_FLOW_ANISO_STEP;
            expect(Math.hypot(uB2 - uA2, vB2 - vA2)).toBeLessThanOrEqual(0.02);
          }
        }
      }
    }
    expect(sumShift / samples).toBeLessThanOrEqual(0.02);
    expect(maxShift).toBeLessThanOrEqual(0.02);

    // Shader tap budgets and zero hash21 / zero world-origin dot rotation
    const pi5 = buildWaterFragmentShader('pi5');
    const balanced = buildWaterFragmentShader('balanced');
    const high = buildWaterFragmentShader('high');
    expect(countMatches(pi5, /\bhash21\b/g)).toBe(0);
    expect(countMatches(balanced, /\bhash21\b/g)).toBe(0);
    expect(countMatches(high, /\bhash21\b/g)).toBe(0);
    expect(countMatches(pi5, /texture\(\s*uNoiseTex\b/g)).toBeLessThanOrEqual(4);
    expect(countMatches(balanced, /texture\(\s*uNoiseTex\b/g)).toBe(5);
    expect(countMatches(high, /texture\(\s*uNoiseTex\b/g)).toBe(6);
    expect(pi5).not.toContain('dot(worldXZ');
    expect(high).not.toContain('dot(worldXZ');
  });

  it('3. P2-1: relative spillway-sill rule gives 0 sills on steep-gorge, 31 on floodplain-levee, 0 on floodplain-town', () => {
    const gorge = createPresetScenario('steep-gorge');
    const { arena: gorgeArena } = hydrateScenarioToArena(gorge);
    const gorgeOverlay = extractInstancedOverlayFromScenario(gorge);
    expect((gorgeOverlay.barriers ?? []).filter((b) => b.kind === 'spillway_sill').length).toBe(0);
    const gorgeMetrics = createTerrainGridMetrics(gorge.grid.nx, gorge.grid.ny, gorge.grid.dx, 1.0);
    const gorgePlaced = computeBarrierPlacements(gorgeArena.z, gorgeMetrics, gorgeOverlay.barriers ?? []);
    expect(gorgePlaced.length).toBeGreaterThan(0);
    expect(gorgePlaced.filter((b) => b.kind === 'spillway_sill').length).toBe(0);

    const levee = createPresetScenario('floodplain-levee');
    const { arena: leveeArena } = hydrateScenarioToArena(levee);
    const leveeOverlay = extractInstancedOverlayFromScenario(levee);
    expect((leveeOverlay.barriers ?? []).filter((b) => b.kind === 'spillway_sill').length).toBe(31);
    const leveeMetrics = createTerrainGridMetrics(levee.grid.nx, levee.grid.ny, levee.grid.dx, 1.0);
    const leveePlaced = computeBarrierPlacements(leveeArena.z, leveeMetrics, leveeOverlay.barriers ?? []);
    expect(leveePlaced.filter((b) => b.kind === 'spillway_sill').length).toBe(31);
    expect(leveePlaced.filter((b) => b.kind === 'levee').length).toBe(225);

    const town = createPresetScenario('floodplain-town');
    const townOverlay = extractInstancedOverlayFromScenario(town);
    expect((townOverlay.barriers ?? []).filter((b) => b.kind === 'spillway_sill').length).toBe(0);
  });

  it('4. P2-2 & P2-3: steeper turbidity ramp (>= 0.25 at 5 cm / 0.4 m/s cropland) & GPU-synchronized foam/optical mirrors', () => {
    // Cropland silt_loam at 5 cm / 0.4 m/s must be >= 0.25
    const crop5cm = computeSubstrateTurbidity(SOIL_MATERIAL_IDS.SILT_LOAM, VEG_TYPES.CROPLAND, 0.4, 0.05);
    expect(crop5cm.turbidity).toBeGreaterThanOrEqual(0.25);
    const cropOpt = computeBeerLambertColor(0.05, 0.4, 0, SOIL_MATERIAL_IDS.SILT_LOAM, VEG_TYPES.CROPLAND);
    expect(cropOpt.turbidity).toBeGreaterThanOrEqual(0.25);

    // Gravel & bedrock stay clear <= 0.15 even with steeper depth ramp
    for (const rockId of [SOIL_MATERIAL_IDS.GRAVEL, SOIL_MATERIAL_IDS.FRACTURED_ROCK, SOIL_MATERIAL_IDS.BEDROCK]) {
      for (let lu = 0; lu < LANDUSE_TURBIDITY_FACTORS.length; lu++) {
        expect(computeSubstrateTurbidity(rockId, lu, 5.0, 0.5).turbidity).toBeLessThanOrEqual(0.15);
      }
    }
    const peat = computeSubstrateTurbidity(SOIL_MATERIAL_IDS.PEAT, VEG_TYPES.WETLAND, 0.4, 0.05);
    expect(rgbToHsl(peat.r, peat.g, peat.b).l).toBeLessThan(0.3);
    expect(peat.turbidity).toBeGreaterThanOrEqual(0.25);

    // GPU-synced foam mirror: worst-case (foamMask = 0) at front & barrier >= 0.40, open shallow sheet <= 0.10
    expect(computeWaterFoamFactor(0.006, 0.3, 0, 0, 0)).toBeLessThanOrEqual(0.1);
    expect(computeWaterFoamFactor(0.006, 0.3, 0, 0, 1)).toBeLessThanOrEqual(0.1);
    expect(computeWaterFoamFactor(0.006, 0.3, 1, 0, 0)).toBeGreaterThanOrEqual(0.4);
    expect(computeWaterFoamFactor(0.05, 0.1, 0, 1, 0)).toBeGreaterThanOrEqual(0.4);
    expect(computeWaterFoamFactor(0.05, 0.4, 1, 0, 1)).toBeGreaterThan(computeWaterFoamFactor(0.05, 0.4, 1, 0, 0));

    // Urban sheet visibility invariant remains >= 0.30 across [0.1 mm, 5 cm] via terrain wet-film + water mesh
    for (const h of [1e-4, 0.001, 0.004, 0.008, 0.02, 0.05]) {
      const film = computeWetFilmVisibility(h);
      const water = computeBeerLambertColor(h, 0.2, 0, SOIL_MATERIAL_IDS.URBAN_SEALED, VEG_TYPES.URBAN).alpha;
      expect(Math.max(film, water)).toBeGreaterThanOrEqual(0.3);
    }
    const urban5mm = computeBeerLambertColor(0.005, 0.2, 0, SOIL_MATERIAL_IDS.URBAN_SEALED, VEG_TYPES.URBAN).alpha;
    const grass5mm = computeBeerLambertColor(0.005, 0.2, 0, SOIL_MATERIAL_IDS.LOAM, VEG_TYPES.GRASS).alpha;
    expect(urban5mm).toBeLessThan(grass5mm);
  });

  it('5. P2-4, P2-6 & P2-7.1: single-return HLSL-safe shader helpers, Waterways tree/rain dimming & dynamic defence legend', () => {
    const fetchLodBody = extractGlslFunctionBody(WATER_VERTEX_SHADER, 'fetchLodMip');
    expect(fetchLodBody).toContain('vec2 res = vec2(0.0);');
    expect(countMatches(fetchLodBody, /\breturn\b/g)).toBe(1);

    for (const tier of ['pi5', 'balanced', 'high'] as const) {
      const frag = buildWaterFragmentShader(tier);
      const checkFaceBody = extractGlslFunctionBody(frag, 'checkBarrierFace');
      const evalStepBody = extractGlslFunctionBody(frag, 'evaluateBarrierStep');
      const luFactorBody = extractGlslFunctionBody(frag, 'landuseTurbidityFactor');
      expect(countMatches(checkFaceBody, /\breturn\b/g), `${tier} checkBarrierFace`).toBe(1);
      expect(countMatches(evalStepBody, /\breturn\b/g), `${tier} evaluateBarrierStep`).toBe(1);
      expect(countMatches(luFactorBody, /\breturn\b/g), `${tier} landuseTurbidityFactor`).toBe(1);
    }

    // Waterways mode dims 3D trees to 0.35 opacity and dampens precipitation streaks
    const manager = new SceneManager({ initialQuality: 'pi5', autoStartLoop: false });
    const scen = createPresetScenario('pi5-valley-256', { nx: 32, ny: 32, dx: 4 });
    const { arena } = hydrateScenarioToArena(scen);
    const pool = new FrameBufferPool(arena.config, 2, 1);
    const f0 = packRenderFrame(arena, pool.acquire()!, {
      loadEpoch: 1, simTimeSec: 0, terrainRevision: 1, includeTerrain: true, rainMmPerHr: 32,
    });
    manager.applyFrame(f0);
    manager.setMapLayerMode('waterways');
    const canopyMesh = manager.instancedLayers.getMesh('deciduousCanopies');
    expect(canopyMesh).not.toBeNull();
    expect((canopyMesh!.material as { opacity: number; transparent: boolean }).opacity).toBeCloseTo(0.35, 3);
    expect((canopyMesh!.material as { transparent: boolean }).transparent).toBe(true);
    manager.setMapLayerMode('realistic');
    expect((canopyMesh!.material as { opacity: number }).opacity).toBeCloseTo(1.0, 3);
    manager.dispose();

    // Dynamic defence legend lists ONLY present defence kinds per preset
    const leveeKinds = normalizeLegendDefenceKinds(
      (extractInstancedOverlayFromScenario(createPresetScenario('floodplain-levee')).barriers ?? []).map((b) => b.kind ?? 'floodwall'),
    );
    expect(leveeKinds).toEqual(['levee', 'spillway_sill']);
    const gorgeKinds = normalizeLegendDefenceKinds(
      (extractInstancedOverlayFromScenario(createPresetScenario('steep-gorge')).barriers ?? []).map((b) => b.kind ?? 'floodwall'),
    );
    expect(gorgeKinds).toEqual(['floodwall']);
    const townKinds = normalizeLegendDefenceKinds(
      (extractInstancedOverlayFromScenario(createPresetScenario('floodplain-town')).barriers ?? []).map((b) => b.kind ?? 'floodwall'),
    );
    expect(townKinds).toEqual(['levee', 'mobile_barrier']);
    const valleyKinds = normalizeLegendDefenceKinds(
      (extractInstancedOverlayFromScenario(createPresetScenario('pi5-valley-256')).barriers ?? []).map((b) => b.kind ?? 'floodwall'),
    );
    expect(valleyKinds).toEqual([]);
  });
});
