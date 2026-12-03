import * as THREE from 'three';
import { type ColumnRect } from '../core/inspect/columnTypes';
import { mapLayerModeToUniform, type MapLayerMode } from './mapLayers';
import { type QualityPresetConfig } from './rendererContracts';

export interface TerrainLightingConfig {
  readonly sunDirection: THREE.Vector3;
  readonly sunColor: THREE.Color;
  readonly skyColor: THREE.Color;
  readonly groundColor: THREE.Color;
  readonly fogColor: THREE.Color;
  readonly fogNear: number;
  readonly fogFar: number;
}

export function makeTerrainDataTex(
  data: Float32Array | Uint8Array,
  nx: number,
  ny: number,
  format: THREE.PixelFormat,
  type: THREE.TextureDataType,
  linear: boolean,
): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, nx, ny, format, type);
  tex.minFilter = linear ? THREE.LinearFilter : THREE.NearestFilter;
  tex.magFilter = linear ? THREE.LinearFilter : THREE.NearestFilter;
  tex.flipY = false;
  tex.generateMipmaps = false;
  return tex;
}

export function applyTerrainQualityUniforms(
  material: THREE.ShaderMaterial | null,
  quality: QualityPresetConfig,
): void {
  if (!material) return;
  material.uniforms.uDetailNoiseStrength!.value = quality.detailNoiseStrength;
}

export function applyTerrainLightingUniforms(
  material: THREE.ShaderMaterial | null,
  cfg: TerrainLightingConfig,
): void {
  if (!material) return;
  const u = material.uniforms;
  (u.uSunDirection!.value as THREE.Vector3).copy(cfg.sunDirection).normalize();
  (u.uSunColor!.value as THREE.Color).copy(cfg.sunColor);
  (u.uSkyColor!.value as THREE.Color).copy(cfg.skyColor);
  (u.uGroundColor!.value as THREE.Color).copy(cfg.groundColor);
  (u.uFogColor!.value as THREE.Color).copy(cfg.fogColor);
  (u.uFogRange!.value as THREE.Vector2).set(cfg.fogNear, cfg.fogFar);
}

export function applyTerrainHoverUniforms(
  material: THREE.ShaderMaterial | null,
  cell: readonly [number, number] | null,
  brushRadiusCells: number,
): void {
  if (!material) return;
  const u = material.uniforms;
  if (cell) {
    (u.uHoveredCell!.value as THREE.Vector2).set(cell[0], cell[1]);
    u.uHasHoveredCell!.value = 1.0;
    u.uBrushRadius!.value = Math.max(0.5, brushRadiusCells);
  } else {
    u.uHasHoveredCell!.value = 0.0;
  }
}

export function applyTerrainAnimTimeUniform(
  material: THREE.ShaderMaterial | null,
  animTimeSec: number,
): void {
  if (!material || !material.uniforms.uTime) return;
  material.uniforms.uTime.value = animTimeSec;
}

export function applyTerrainMapLayerUniform(
  material: THREE.ShaderMaterial | null,
  mode: MapLayerMode,
): void {
  if (!material || !material.uniforms.uMapLayerMode) return;
  material.uniforms.uMapLayerMode.value = mapLayerModeToUniform(mode);
}

export function applyTerrainOverlayFlagsUniforms(
  material: THREE.ShaderMaterial | null,
  hasOverlay: boolean,
  hasBedrock: boolean,
): void {
  if (!material) return;
  if (material.uniforms.uHasOverlay) material.uniforms.uHasOverlay.value = hasOverlay ? 1.0 : 0.0;
  if (material.uniforms.uHasBedrock) material.uniforms.uHasBedrock.value = hasBedrock ? 1.0 : 0.0;
}

export function applyTerrainSelectionRectUniform(
  material: THREE.ShaderMaterial | null,
  rect: ColumnRect | null,
): void {
  if (!material) return;
  const u = material.uniforms;
  if (!u.uHasSelection || !u.uSelectionRect) return;
  if (rect) {
    (u.uSelectionRect.value as THREE.Vector4).set(rect.x0, rect.y0, rect.x1, rect.y1);
    u.uHasSelection.value = 1.0;
  } else {
    u.uHasSelection.value = 0.0;
  }
}
