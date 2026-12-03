import type * as THREE from 'three';
import { type FlowFieldTextures } from './flowFieldTextures';
import { mapLayerModeToUniform, type MapLayerMode } from './mapLayers';
import { type QualityPresetConfig } from './rendererContracts';
import { createWaterShaderMaterial } from './shaders/waterShader.glsl';
import { syncChunkGeometryVolumes, type TerrainChunkBounds, type TerrainLodLevel } from './terrainChunks';
import { type TerrainGridMetrics } from './terrainMath';
import { type TerrainLightingConfig } from './terrainMaterialBindings';

export type WaterLodMaterialTriple = [THREE.ShaderMaterial, THREE.ShaderMaterial, THREE.ShaderMaterial];

export interface WaterChunkNode {
  readonly bounds: TerrainChunkBounds;
  readonly mesh: THREE.Mesh;
  readonly geometry: THREE.BufferGeometry;
  readonly lodIndices: readonly [THREE.BufferAttribute, THREE.BufferAttribute, THREE.BufferAttribute];
  currentLod: TerrainLodLevel;
}

/** Builds LOD 0/1/2 water shader materials bound to shared FlowFieldTextures for the active quality tier. */
export function createWaterLodMaterials(
  flowField: FlowFieldTextures,
  metrics: TerrainGridMetrics,
  quality: QualityPresetConfig,
  mapLayerMode: MapLayerMode,
): WaterLodMaterialTriple {
  const baseParams = {
    elevationTex: flowField.getElevationTex()!,
    flowTex: flowField.getFlowTex()!,
    depthMip1Tex: flowField.getDepthMip1Tex()!,
    depthMip2Tex: flowField.getDepthMip2Tex()!,
    channelMaskTex: flowField.getChannelMaskTex()!,
    barrierMaskTex: flowField.getBarrierMaskTex()!,
    noiseTex: flowField.getNoiseTex(),
    sedimentPaletteTex: flowField.getSedimentPaletteTex(),
    topSoilTex: flowField.getTopSoilTex()!,
    landuseTex: flowField.getLanduseTex()!,
    nx: metrics.nx,
    ny: metrics.ny,
    dx: metrics.dx,
    verticalExaggeration: metrics.verticalExaggeration,
    qualityPreset: quality.id,
    reflectionsEnabled: quality.waterReflections,
    detailStrength: quality.detailNoiseStrength,
    mapLayerMode,
  };
  return [
    createWaterShaderMaterial({ ...baseParams, lodLevel: 0 }),
    createWaterShaderMaterial({ ...baseParams, lodLevel: 1 }),
    createWaterShaderMaterial({ ...baseParams, lodLevel: 2 }),
  ];
}

export function applyWaterMaterialsTime(materials: WaterLodMaterialTriple | null, animTimeSec: number): void {
  if (!materials) return;
  for (const mat of materials) mat.uniforms.uTime!.value = animTimeSec;
}

export function applyWaterMaterialsMapLayer(materials: WaterLodMaterialTriple | null, mode: MapLayerMode): void {
  if (!materials) return;
  const uVal = mapLayerModeToUniform(mode);
  for (const mat of materials) mat.uniforms.uMapLayerMode!.value = uVal;
}

export function applyWaterMaterialsQuality(
  materials: WaterLodMaterialTriple | null,
  preset: QualityPresetConfig,
): void {
  if (!materials) return;
  for (const mat of materials) {
    mat.uniforms.uReflectionsEnabled!.value = preset.waterReflections ? 1.0 : 0.0;
    mat.uniforms.uDetailStrength!.value = preset.detailNoiseStrength;
  }
}

export function applyWaterMaterialsLighting(
  materials: WaterLodMaterialTriple | null,
  cfg: TerrainLightingConfig,
): void {
  if (!materials) return;
  for (const mat of materials) {
    const u = mat.uniforms;
    (u.uSunDirection!.value as THREE.Vector3).copy(cfg.sunDirection).normalize();
    (u.uSunColor!.value as THREE.Color).copy(cfg.sunColor);
    (u.uSkyColor!.value as THREE.Color).copy(cfg.skyColor);
    (u.uGroundColor!.value as THREE.Color).copy(cfg.groundColor);
    (u.uFogColor!.value as THREE.Color).copy(cfg.fogColor);
    (u.uFogRange!.value as THREE.Vector2).set(cfg.fogNear, cfg.fogFar);
  }
}

export function disposeWaterLodMaterials(materials: WaterLodMaterialTriple | null): void {
  if (!materials) return;
  for (const mat of materials) mat.dispose();
}

/** Updates water chunk bounding boxes/spheres with flood depth headroom for accurate frustum culling. */
export function syncWaterChunkHeadroomVolumes(
  chunks: readonly WaterChunkNode[],
  elevation: Float32Array,
  metrics: TerrainGridMetrics,
  headroomM: number,
): void {
  syncChunkGeometryVolumes(chunks, elevation, metrics);
  const padY = headroomM * metrics.verticalExaggeration;
  for (const chunk of chunks) {
    chunk.bounds.maxY += padY;
    chunk.bounds.centerY = (chunk.bounds.minY + chunk.bounds.maxY) * 0.5;
    chunk.bounds.radius = Math.hypot(
      (chunk.bounds.maxX - chunk.bounds.minX) * 0.5,
      (chunk.bounds.maxY - chunk.bounds.minY) * 0.5,
      (chunk.bounds.maxZ - chunk.bounds.minZ) * 0.5,
    );
    chunk.geometry.boundingBox!.max.y = chunk.bounds.maxY;
    chunk.geometry.boundingSphere!.center.y = chunk.bounds.centerY;
    chunk.geometry.boundingSphere!.radius = Math.max(1e-3, chunk.bounds.radius);
  }
}
