import { describe, expect, it } from 'vitest';
import { createGridConfig, createSimStateArena } from '../../src/core/state/arena';
import { SOIL_MATERIAL_IDS, SOIL_MATERIALS } from '../../src/core/state/soilProfiles';
import { VEG_TYPES } from '../../src/core/state/vegetationSpecs';
import { createPresetScenario } from '../../src/presets/presetRegistry';
import {
  classifyWaterwayStage,
  WATERWAYS_HILLSHADE_HEX,
  WATERWAYS_STAGES,
} from '../../src/renderer/mapLayers';
import { generateTileableNoiseRg8, WATER_NOISE_SIZE } from '../../src/renderer/noiseTexture';
import { SceneManager } from '../../src/renderer/sceneManager';
import {
  buildSedimentPaletteRgba,
  computeSubstrateTurbidity,
  LANDUSE_TURBIDITY_FACTORS,
  rgbToHsl,
  SEDIMENT_PALETTE_ENTRIES,
  SEDIMENT_PALETTE_SIZE,
} from '../../src/renderer/sedimentPalette';
import { buildWaterFragmentShader } from '../../src/renderer/shaders/waterShader.glsl';
import { SimController } from '../../src/ui/simController';
import {
  collectFrameTransferables,
  FrameBufferPool,
  packRenderFrame,
  stripOneShotTerrainBuffers,
} from '../../src/worker/framePacker';
import { type WorkerCommand, type WorkerEvent } from '../../src/worker/protocol';
import { SimWorkerClient, type WorkerPortLike } from '../../src/worker/workerClient';
import { SimWorkerRuntime } from '../../src/worker/workerRuntime';

function countMatches(source: string, pattern: RegExp): number {
  return (source.match(pattern) ?? []).length;
}

describe('Session 21.2: Living Shallow Water, Substrate Turbidity & Waterways Layer', () => {
  it('1. generates a byte-deterministic, seamlessly tileable 128² RG8 noise texture', () => {
    const a = generateTileableNoiseRg8(WATER_NOISE_SIZE);
    const b = generateTileableNoiseRg8(WATER_NOISE_SIZE);
    expect(a.length).toBe(WATER_NOISE_SIZE * WATER_NOISE_SIZE * 2);
    expect(Buffer.compare(Buffer.from(a), Buffer.from(b))).toBe(0);

    // Measure interior adjacent diffs vs. periodic boundary wrap diffs (x=127->0 and y=127->0)
    const size = WATER_NOISE_SIZE;
    let maxInteriorStep = 0;
    let maxSeamStepX = 0;
    let maxSeamStepY = 0;
    let minR = 255;
    let maxR = 0;
    let minG = 255;
    let maxG = 0;
    let diffRG = 0;

    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const off = (y * size + x) * 2;
        const r = a[off]!;
        const g = a[off + 1]!;
        if (r < minR) minR = r;
        if (r > maxR) maxR = r;
        if (g < minG) minG = g;
        if (g > maxG) maxG = g;
        diffRG += Math.abs(r - g);

        if (x + 1 < size) {
          const right = a[(y * size + x + 1) * 2]!;
          maxInteriorStep = Math.max(maxInteriorStep, Math.abs(r - right));
        }
        if (y + 1 < size) {
          const down = a[((y + 1) * size + x) * 2]!;
          maxInteriorStep = Math.max(maxInteriorStep, Math.abs(r - down));
        }
      }
      const leftEdge = a[(y * size) * 2]!;
      const rightEdge = a[(y * size + size - 1) * 2]!;
      maxSeamStepX = Math.max(maxSeamStepX, Math.abs(leftEdge - rightEdge));
    }
    for (let x = 0; x < size; x++) {
      const topEdge = a[x * 2]!;
      const bottomEdge = a[((size - 1) * size + x) * 2]!;
      maxSeamStepY = Math.max(maxSeamStepY, Math.abs(topEdge - bottomEdge));
    }

    expect(maxR - minR).toBeGreaterThan(200);
    expect(maxG - minG).toBeGreaterThan(200);
    expect(diffRG / (size * size)).toBeGreaterThan(20); // R and G channels are decorrelated
    // Seamless wrap: edge-to-edge jump must not exceed interior smoothness
    expect(maxSeamStepX).toBeLessThanOrEqual(maxInteriorStep + 2);
    expect(maxSeamStepY).toBeLessThanOrEqual(maxInteriorStep + 2);
  });

  it('2. satisfies all substrate turbidity palette & monotonicity criteria', () => {
    expect(SEDIMENT_PALETTE_SIZE).toBe(16);
    expect(SEDIMENT_PALETTE_ENTRIES.length).toBe(16);
    expect(buildSedimentPaletteRgba().length).toBe(64);
    for (const mat of SOIL_MATERIALS) {
      expect(SEDIMENT_PALETTE_ENTRIES[mat.id]?.code).toBe(mat.code);
    }

    // Clay, clay_loam, silt_loam, loam, sandy_loam, sand all fall in ochre/beige hue 25-45 deg
    const ochreIds = [
      SOIL_MATERIAL_IDS.CLAY,
      SOIL_MATERIAL_IDS.CLAY_LOAM,
      SOIL_MATERIAL_IDS.SILT_LOAM,
      SOIL_MATERIAL_IDS.LOAM,
      SOIL_MATERIAL_IDS.SANDY_LOAM,
      SOIL_MATERIAL_IDS.LOAMY_SAND,
      SOIL_MATERIAL_IDS.SAND,
    ];
    for (const id of ochreIds) {
      const sample = computeSubstrateTurbidity(id, VEG_TYPES.CROPLAND, 1.2, 0.25);
      const { h } = rgbToHsl(sample.r, sample.g, sample.b);
      expect(h, `Material ${id} hue=${h.toFixed(1)}`).toBeGreaterThanOrEqual(25);
      expect(h, `Material ${id} hue=${h.toFixed(1)}`).toBeLessThanOrEqual(45);
    }

    // Gravel, fractured rock, bedrock remain clear blue-green with turbidity <= 0.15 across all landuses & speeds
    for (const rockId of [SOIL_MATERIAL_IDS.GRAVEL, SOIL_MATERIAL_IDS.FRACTURED_ROCK, SOIL_MATERIAL_IDS.BEDROCK]) {
      for (let lu = 0; lu < LANDUSE_TURBIDITY_FACTORS.length; lu++) {
        const s = computeSubstrateTurbidity(rockId, lu, 5.0, 1.5);
        expect(s.turbidity, `rockId=${rockId} lu=${lu}`).toBeLessThanOrEqual(0.15);
      }
    }

    // Peat has dark tea humic lightness L < 0.30
    const peat = computeSubstrateTurbidity(SOIL_MATERIAL_IDS.PEAT, VEG_TYPES.WETLAND, 0.4, 0.2);
    const peatHsl = rgbToHsl(peat.r, peat.g, peat.b);
    expect(peatHsl.l).toBeLessThan(0.3);
    expect(peat.turbidity).toBeGreaterThan(0.15);

    // Landuse erodibility order: cropland > grass > forest > urban
    const tCrop = computeSubstrateTurbidity(SOIL_MATERIAL_IDS.LOAM, VEG_TYPES.CROPLAND, 1.0, 0.2).turbidity;
    const tGrass = computeSubstrateTurbidity(SOIL_MATERIAL_IDS.LOAM, VEG_TYPES.GRASS, 1.0, 0.2).turbidity;
    const tForest = computeSubstrateTurbidity(SOIL_MATERIAL_IDS.LOAM, VEG_TYPES.DECIDUOUS_FOREST, 1.0, 0.2).turbidity;
    const tUrban = computeSubstrateTurbidity(SOIL_MATERIAL_IDS.URBAN_SEALED, VEG_TYPES.URBAN, 1.0, 0.2).turbidity;
    expect(tCrop).toBeGreaterThan(tGrass);
    expect(tGrass).toBeGreaterThan(tForest);
    expect(tForest).toBeGreaterThan(tUrban);
    expect(tUrban).toBeLessThanOrEqual(0.15);

    // Strictly monotonic in velocity for all erodible materials
    const speeds = [0, 0.15, 0.5, 1.2, 2.5, 4.5];
    for (const id of [SOIL_MATERIAL_IDS.CLAY, SOIL_MATERIAL_IDS.LOAM, SOIL_MATERIAL_IDS.SAND, SOIL_MATERIAL_IDS.PEAT]) {
      let prev = -1;
      for (const v of speeds) {
        const cur = computeSubstrateTurbidity(id, VEG_TYPES.CROPLAND, v, 0.25).turbidity;
        expect(cur).toBeGreaterThan(prev);
        prev = cur;
      }
    }
    expect(computeSubstrateTurbidity(SOIL_MATERIAL_IDS.CLAY, VEG_TYPES.CROPLAND, 2.0, 0).turbidity).toBe(0);
  });

  it('3. transfers topSoilMaterial ONLY on terrainRevision change (0 bytes steady-state) & strips on return', () => {
    const cfg = createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 });
    const arena = createSimStateArena(cfg);
    arena.layerMatId.fill(SOIL_MATERIAL_IDS.CLAY, 0, arena.cellCount);
    arena.layerMatId[5] = SOIL_MATERIAL_IDS.PEAT;

    const pool = new FrameBufferPool(cfg, 2, 1);
    const revFrame = packRenderFrame(arena, pool.acquire()!, {
      loadEpoch: 1, simTimeSec: 0, terrainRevision: 1, includeTerrain: true,
    });
    expect(revFrame.topSoilMaterial?.byteLength).toBe(256);
    expect(revFrame.topSoilMaterial?.[0]).toBe(SOIL_MATERIAL_IDS.CLAY);
    expect(revFrame.topSoilMaterial?.[5]).toBe(SOIL_MATERIAL_IDS.PEAT);
    expect(collectFrameTransferables(revFrame)).toContain(revFrame.topSoilMaterial!.buffer);

    const stripped = stripOneShotTerrainBuffers(revFrame);
    expect(stripped.topSoilMaterial).toBeUndefined();
    expect(pool.release(stripped)).toBe(true);

    const steadyFrame = packRenderFrame(arena, pool.acquire()!, {
      loadEpoch: 1, simTimeSec: 1.0, terrainRevision: 1, includeTerrain: false,
    });
    expect(steadyFrame.topSoilMaterial).toBeUndefined();
    expect(collectFrameTransferables(steadyFrame).length).toBe(6);
    expect(pool.release(steadyFrame)).toBe(true);
  });

  it('4. compiles pi5 water shader with 0 hash21 calls and <= 6 uNoiseTex taps (plus balanced/high tiers)', () => {
    const pi5Glsl = buildWaterFragmentShader('pi5');
    const balancedGlsl = buildWaterFragmentShader('balanced');
    const highGlsl = buildWaterFragmentShader('high');

    expect(pi5Glsl).toContain('#define WATER_QUALITY_TIER 0');
    expect(countMatches(pi5Glsl, /\bhash21\b/g)).toBe(0);
    const pi5NoiseTaps = countMatches(pi5Glsl, /texture\(\s*uNoiseTex\b/g);
    expect(pi5NoiseTaps).toBeGreaterThanOrEqual(1);
    expect(pi5NoiseTaps).toBeLessThanOrEqual(6);
    expect(pi5Glsl).not.toContain('reflect(-viewDir');

    expect(balancedGlsl).toContain('#define WATER_QUALITY_TIER 1');
    expect(countMatches(balancedGlsl, /\bhash21\b/g)).toBe(0);
    expect(balancedGlsl).toContain('reflect(-viewDir');

    expect(highGlsl).toContain('#define WATER_QUALITY_TIER 2');
    expect(countMatches(highGlsl, /\bhash21\b/g)).toBe(0);
    expect(countMatches(highGlsl, /texture\(\s*uNoiseTex\b/g)).toBeGreaterThan(pi5NoiseTaps);
  });

  it('5. classifies Waterways 4 stages with validated palette & syncs SceneManager/SimController layer mode', () => {
    expect(WATERWAYS_HILLSHADE_HEX).toBe('#efece6');
    expect(WATERWAYS_STAGES.map((s) => s.hex)).toEqual(['#74a9dd', '#4a8fd6', '#2766b8', '#16427a']);
    expect(new Set(WATERWAYS_STAGES.map((s) => s.pattern)).size).toBe(4);

    // Strictly decreasing lightness along the 4-stage ramp
    const lightnesses = WATERWAYS_STAGES.map((s) => rgbToHsl(s.rgb[0], s.rgb[1], s.rgb[2]).l);
    for (let i = 1; i < lightnesses.length; i++) {
      expect(lightnesses[i]!).toBeLessThan(lightnesses[i - 1]!);
    }

    expect(classifyWaterwayStage(0, 0, 0)).toBeNull();
    expect(classifyWaterwayStage(0.002, 0.12, 0)).toBe('slopeRunoff');
    expect(classifyWaterwayStage(0.02, 0.18, 0)).toBe('slopeRunoff');
    expect(classifyWaterwayStage(0.02, 0.01, 0)).toBe('pondedRain');
    expect(classifyWaterwayStage(0.12, 0.02, 0)).toBe('overbankFlood');
    expect(classifyWaterwayStage(0.45, 0.6, 1)).toBe('riverChannel');

    // End-to-end SceneManager + SimController layer toggle & quality tier shader recompile
    const listeners = new Set<(ev: MessageEvent<WorkerEvent>) => void>();
    const runtime = new SimWorkerRuntime({
      postEvent: (ev, transfer) => {
        const delivered = structuredClone(ev, { transfer });
        for (const l of listeners) l({ data: delivered } as MessageEvent<WorkerEvent>);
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

    const scen = createPresetScenario('pi5-valley-256', { nx: 32, ny: 32, dx: 4 });
    ctrl.importScenarioJson(JSON.stringify(scen));
    expect(ctrl.getState().mapLayer).toBe('realistic');
    expect(scene.waterSurface.getMaterial()!.fragmentShader).toContain('#define WATER_QUALITY_TIER 0');
    expect(scene.waterSurface.getMaterial()!.uniforms.uMapLayerMode!.value).toBe(0);

    ctrl.setMapLayer('waterways');
    expect(ctrl.getState().mapLayer).toBe('waterways');
    expect(scene.getMapLayerMode()).toBe('waterways');
    expect(scene.waterSurface.getMaterial()!.uniforms.uMapLayerMode!.value).toBe(1);

    ctrl.setQuality('high');
    expect(scene.waterSurface.getMaterial()!.fragmentShader).toContain('#define WATER_QUALITY_TIER 2');
    expect(scene.waterSurface.getMaterial()!.uniforms.uMapLayerMode!.value).toBe(1);

    ctrl.dispose();
  });
});
