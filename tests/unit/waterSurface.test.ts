import type * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { createGridConfig, createSimStateArena } from '../../src/core/state/arena';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { buildPi5ValleyScenario } from '../../src/presets/scenarios/pi5Valley';
import { GEOLOGY_CURTAIN_PLUGIN_ID } from '../../src/renderer/geologyCurtain';
import { getQualityPreset } from '../../src/renderer/rendererContracts';
import { SceneManager } from '../../src/renderer/sceneManager';
import {
  computeBeerLambertColor,
  computeFresnelReflectance,
  computeWaterFoamFactor,
  computeWaterVertexY,
  WATER_DRY_THRESHOLD_M,
  WATER_FRESNEL_F0,
} from '../../src/renderer/shaders/waterShader.glsl';
import {
  packFlowTextureData,
  WATER_SURFACE_PLUGIN_ID,
  WaterSurface,
} from '../../src/renderer/waterSurface';
import {
  collectFrameTransferables,
  FrameBufferPool,
  packRenderFrame,
} from '../../src/worker/framePacker';

describe('Water shader physical helpers: displacement, Beer-Lambert turbidity, foam, and Fresnel', () => {
  it('displaces wet vertices to z+h+bias and clamps dry bank vertices to prevent riverbank climbing', () => {
    expect(WATER_DRY_THRESHOLD_M).toBe(1e-4);

    // Wet cell sits slightly above z + h to prevent z-fighting
    const wetY = computeWaterVertexY(10.0, 0.5, null, 1.0);
    expect(wetY).toBeGreaterThan(10.5);
    expect(wetY).toBeLessThan(10.52);

    // Steep dry riverbank (z = 12.0) adjacent to wet channel (eta = 10.5) must clamp to 10.5, not climb to 12.0!
    const steepDryBankY = computeWaterVertexY(12.0, 0.0, 10.5, 1.0);
    expect(steepDryBankY).toBeCloseTo(10.5, 5);

    // Flat dry bank (z = 10.0) adjacent to shallow wet cell (eta = 10.1) dips slightly under bed
    const flatDryBankY = computeWaterVertexY(10.0, 0.0, 10.1, 1.0);
    expect(flatDryBankY).toBeLessThan(10.0);

    // Isolated dry cell sits cleanly below terrain
    expect(computeWaterVertexY(10.0, 0.0, null, 1.0)).toBeCloseTo(9.95, 5);
  });

  it('computes Beer-Lambert depth absorption, velocity turbidity, advected foam, and quality-gated Fresnel', () => {
    // Dry cells produce zero alpha and zero foam
    expect(computeBeerLambertColor(0, 2.0).alpha).toBe(0);
    expect(computeBeerLambertColor(WATER_DRY_THRESHOLD_M, 1.0).alpha).toBe(0);
    expect(computeWaterFoamFactor(0, 3.0)).toBe(0);

    // Beer-Lambert: red absorbs fastest, then green, then blue; deeper water is more opaque
    const shallow = computeBeerLambertColor(0.08, 0.0);
    const deep = computeBeerLambertColor(2.0, 0.0);
    expect(shallow.transmittance[0]).toBeLessThan(shallow.transmittance[1]);
    expect(shallow.transmittance[1]).toBeLessThan(shallow.transmittance[2]);
    expect(deep.alpha).toBeGreaterThan(shallow.alpha);
    expect(deep.b).toBeLessThan(shallow.b);

    // Fast flood flow raises sediment turbidity and shifts water warmer (higher red/blue ratio)
    const stillDeep = computeBeerLambertColor(1.0, 0.0);
    const turbidDeep = computeBeerLambertColor(1.0, 2.4);
    expect(turbidDeep.turbidity).toBeGreaterThan(stillDeep.turbidity);
    expect(turbidDeep.r / turbidDeep.b).toBeGreaterThan(stillDeep.r / stillDeep.b);

    // Foam increases monotonically with flow speed and activates at fronts rather than shallow sheets
    const slowFoam = computeWaterFoamFactor(0.5, 0.2);
    const mediumFoam = computeWaterFoamFactor(0.5, 1.2);
    const rapidFoam = computeWaterFoamFactor(0.5, 2.8);
    expect(slowFoam).toBe(0);
    expect(mediumFoam).toBeGreaterThan(0);
    expect(rapidFoam).toBeGreaterThan(mediumFoam);
    expect(computeWaterFoamFactor(0.006, 0.3, 0)).toBeLessThanOrEqual(0.1);
    expect(computeWaterFoamFactor(0.006, 0.3, 1)).toBeGreaterThanOrEqual(0.4);

    // Fresnel sky reflection respects QualityPresetConfig.waterReflections
    expect(computeFresnelReflectance(0.1, false)).toBe(0);
    expect(computeFresnelReflectance(1.0, true)).toBeCloseTo(WATER_FRESNEL_F0, 5);
    expect(computeFresnelReflectance(0.0, true)).toBeCloseTo(1.0, 5);
    expect(computeFresnelReflectance(0.2, true)).toBeGreaterThan(computeFresnelReflectance(0.8, true));
  });

  it('packs RGBA32F flow buffers cleanly while zeroing dry, negative, and non-finite cells', () => {
    const h = new Float32Array([0, 5e-5, 0.4, 1.25, Number.NaN]);
    const vx = new Float32Array([9, 3, 0.6, 3.0, 1]);
    const vy = new Float32Array([9, 4, 0.8, -4.0, 1]);
    const out = new Float32Array(h.length * 4);

    const summary = packFlowTextureData(h, vx, vy, out);
    expect(summary.wetCellCount).toBe(2);
    expect(summary.maxDepthM).toBeCloseTo(1.25, 5);
    expect(summary.maxSpeedMs).toBeCloseTo(5.0, 5);

    // Dry cell 1 (5e-5 < 1e-4) and NaN cell 4 must be zeroed
    expect(Array.from(out.slice(4, 8))).toEqual([0, 0, 0, 0]);
    expect(Array.from(out.slice(16, 20))).toEqual([0, 0, 0, 0]);
    // Wet cell 2 -> [0.4, 0.6, 0.8, 1.0]
    expect(out[8]).toBeCloseTo(0.4, 5);
    expect(out[9]).toBeCloseTo(0.6, 5);
    expect(out[10]).toBeCloseTo(0.8, 5);
    expect(out[11]).toBeCloseTo(1.0, 5);
  });
});

describe('WaterSurface & GeologyCurtain SceneManager plugin integration', () => {
  it('aligns water chunks watertightly with TerrainMesh, toggles Fresnel by preset, and expands flood bounds', () => {
    const scenario = buildPi5ValleyScenario({ nx: 128, ny: 128, dx: 2 });
    const { arena } = hydrateScenarioToArena(scenario);
    // Inject a fast river surge in the middle cells
    for (let y = 50; y < 70; y++) {
      for (let x = 50; x < 70; x++) {
        const idx = y * 128 + x;
        arena.h[idx] = 1.8;
        arena.qx[idx] = 3.6;
        arena.qy[idx] = 0.9;
      }
    }

    const pool = new FrameBufferPool(arena.config);
    const manager = new SceneManager({ initialQuality: 'pi5', autoStartLoop: false });
    expect(manager.scene.children).toContain(manager.geologyCurtain.group);
    expect(manager.scene.children).toContain(manager.waterSurface.group);

    const packed = packRenderFrame(arena, pool.acquire()!, {
      simTimeSec: 12,
      terrainRevision: 1,
      includeTerrain: true,
    });
    const transferred = structuredClone(packed, { transfer: collectFrameTransferables(packed) });
    manager.applyFrame(transferred);

    // WaterSurface chunk count and vertex layout match TerrainMesh 1-to-1
    expect(manager.waterSurface.getStats().chunkCount).toBe(manager.terrainMesh.getChunkCount());
    expect(manager.waterSurface.getStats().wetCellCount).toBeGreaterThanOrEqual(400);
    expect(manager.waterSurface.getStats().maxDepthM).toBeGreaterThanOrEqual(Math.fround(1.8));

    const terrainChunk0 = manager.terrainMesh.group.children[0] as THREE.Mesh;
    const waterChunk0 = manager.waterSurface.group.children[0] as THREE.Mesh;
    const tPos = terrainChunk0.geometry.getAttribute('position') as THREE.BufferAttribute;
    const wPos = waterChunk0.geometry.getAttribute('position') as THREE.BufferAttribute;
    expect(wPos.count).toBe(tPos.count);
    expect(wPos.getX(0)).toBe(tPos.getX(0));
    expect(wPos.getZ(0)).toBe(tPos.getZ(0));
    // Water chunk vertical AABB includes flood depth headroom above terrain AABB
    expect(waterChunk0.geometry.boundingBox!.max.y).toBeGreaterThan(
      terrainChunk0.geometry.boundingBox!.max.y,
    );

    // Quality presets propagate waterReflections uniform accurately
    expect(manager.waterSurface.getMaterial()!.uniforms.uReflectionsEnabled!.value).toBe(0.0);
    manager.setQualityPreset('balanced');
    expect(manager.waterSurface.getMaterial()!.uniforms.uReflectionsEnabled!.value).toBe(1.0);
    manager.setQualityPreset('pi5');
    expect(manager.waterSurface.getMaterial()!.uniforms.uReflectionsEnabled!.value).toBe(0.0);

    // renderNow updates water LODs and advances wave animation time
    const timeBefore = manager.waterSurface.getStats().animTimeSec;
    manager.cameraRig.setPose([0, 700, 700], [0, 0, 0]);
    manager.renderNow();
    expect(manager.waterSurface.getStats().animTimeSec).toBeGreaterThan(timeBefore);
    const lodCounts = manager.waterSurface.getStats().lodCounts;
    expect(lodCounts[0] + lodCounts[1] + lodCounts[2]).toBe(manager.terrainMesh.getChunkCount());

    // Unregistering default plugins disposes cleanly
    manager.unregisterPlugin(WATER_SURFACE_PLUGIN_ID);
    manager.unregisterPlugin(GEOLOGY_CURTAIN_PLUGIN_ID);
    expect(manager.waterSurface.group.children.length).toBe(0);
    expect(manager.geologyCurtain.group.children.length).toBe(0);

    // Standalone WaterSurface supports preset before first frame and clean dispose
    const standalone = new WaterSurface();
    standalone.setQualityPreset(getQualityPreset('high'));
    const tinyArena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 }));
    const tinyFrame = packRenderFrame(tinyArena, new FrameBufferPool(tinyArena.config).acquire()!, {
      simTimeSec: 0,
      terrainRevision: 1,
      includeTerrain: true,
    });
    standalone.applyFrame(tinyFrame);
    expect(standalone.getMaterial()!.uniforms.uReflectionsEnabled!.value).toBe(1.0);
    standalone.dispose();
    manager.dispose();
  });
});
