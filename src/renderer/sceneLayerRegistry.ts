import * as THREE from 'three';
import { type FlowFieldTextures } from './flowFieldTextures';
import { type GeologyCurtain } from './geologyCurtain';
import { type InstancedLayers } from './instancedLayers';
import { type MapLayerMode } from './mapLayers';
import { type PrecipitationLayer } from './precipitationLayer';
import {
  type QualityPresetConfig,
  type RendererLayerPlugin,
  type RenderFrameTransfer,
  type SurfaceProbeSample,
} from './rendererContracts';
import { type TerrainMesh } from './terrainMesh';
import { type WaterSurface } from './waterSurface';
import { SCENE_GROUND_HEX, SCENE_SKY_AMBIENT_HEX, SCENE_SKY_HEX, SCENE_SUN_DIR, SCENE_SUN_HEX } from './webglContext';

export interface SceneLayerTargets {
  readonly scene: THREE.Scene;
  readonly sunLight: THREE.DirectionalLight;
  readonly flowField: FlowFieldTextures;
  readonly terrainMesh: TerrainMesh;
  readonly geologyCurtain: GeologyCurtain;
  readonly waterSurface: WaterSurface;
  readonly instancedLayers: InstancedLayers;
  readonly precipitationLayer: PrecipitationLayer;
}

/**
 * Manages RendererLayerPlugin registration, frame/quality/mapLayer fan-out, overcast lighting,
 * and zero-Worker-message main-thread surface sampling (extracted from SceneManager).
 */
export class SceneLayerRegistry {
  private readonly targets: SceneLayerTargets;
  private readonly plugins = new Map<string, RendererLayerPlugin>();
  private mapLayerMode: MapLayerMode = 'realistic';
  private lastWeatherOvercast = -1;

  constructor(targets: SceneLayerTargets, initialQuality: QualityPresetConfig) {
    this.targets = targets;
    this.register(targets.geologyCurtain, initialQuality);
    this.register(targets.waterSurface, initialQuality);
    this.register(targets.instancedLayers, initialQuality);
    this.register(targets.precipitationLayer, initialQuality);
  }

  getMapLayerMode(): MapLayerMode { return this.mapLayerMode; }
  getLastWeatherOvercast(): number { return this.lastWeatherOvercast; }
  hasShallowBedrock(): boolean { return this.targets.flowField.hasShallowBedrock(); }

  register(plugin: RendererLayerPlugin, quality: QualityPresetConfig): void {
    const existing = this.plugins.get(plugin.id);
    if (existing && existing !== plugin) existing.dispose();
    this.plugins.set(plugin.id, plugin);
    plugin.setQualityPreset?.(quality);
  }

  unregister(id: string): void {
    const existing = this.plugins.get(id);
    if (!existing) return;
    existing.dispose();
    this.plugins.delete(id);
  }

  applyFrame(frame: RenderFrameTransfer): void {
    this.targets.flowField.updateFromFrame(frame);
    this.targets.terrainMesh.updateFromFrame(frame);
    for (const plugin of this.plugins.values()) plugin.applyFrame(frame);
  }

  setQualityPreset(quality: QualityPresetConfig): void {
    this.targets.terrainMesh.setQualityPreset(quality);
    for (const plugin of this.plugins.values()) plugin.setQualityPreset?.(quality);
  }

  setMapLayerMode(mode: MapLayerMode): void {
    this.mapLayerMode = mode;
    this.targets.terrainMesh.setMapLayerMode(mode);
    this.targets.waterSurface.setMapLayerMode(mode);
    this.targets.instancedLayers.setMapLayerMode(mode);
    this.targets.precipitationLayer.setMapLayerMode(mode);
  }

  updateAll(cameraPos: THREE.Vector3): void {
    const camTuple: readonly [number, number, number] = [cameraPos.x, cameraPos.y, cameraPos.z];
    for (const plugin of this.plugins.values()) plugin.update?.(camTuple);
    this.targets.terrainMesh.setAnimTime(this.targets.waterSurface.getAnimTimeSec());
  }

  syncLightingAndFog(overcast = 0): void {
    const metrics = this.targets.terrainMesh.getMetrics();
    if (!metrics) return;
    const t = Math.max(0, Math.min(1, overcast));
    this.lastWeatherOvercast = t;
    const maxSpan = Math.max(metrics.widthM, metrics.depthM);
    const fogNear = maxSpan * 1.15;
    const fogFar = maxSpan * 4.0;
    const skyCol = new THREE.Color(SCENE_SKY_HEX).lerp(new THREE.Color(0x98aec2), t * 0.48);
    const skyAmb = new THREE.Color(SCENE_SKY_AMBIENT_HEX).lerp(new THREE.Color(0x8ea2b5), t * 0.42);
    const sunCol = new THREE.Color(SCENE_SUN_HEX).lerp(new THREE.Color(0xdbe4ed), t * 0.36);
    this.targets.scene.background = skyCol.clone();
    this.targets.scene.fog = new THREE.Fog(skyCol.getHex(), fogNear, fogFar);
    this.targets.sunLight.intensity = 1.35 - 0.34 * t;
    const lighting = {
      sunDirection: SCENE_SUN_DIR, sunColor: sunCol,
      skyColor: skyAmb, groundColor: new THREE.Color(SCENE_GROUND_HEX),
      fogColor: skyCol, fogNear, fogFar,
    };
    this.targets.terrainMesh.setLighting(lighting);
    this.targets.geologyCurtain.setLighting(lighting);
    this.targets.waterSurface.setLighting(lighting);
  }

  /**
   * Samples live flow depth, velocity, surface moisture, landuse, topsoil & active overlay scalar
   * at grid cell (x, y) directly from main-thread renderer buffers (0 Worker messages).
   */
  sampleSurface(x: number, y: number): SurfaceProbeSample | null {
    const { nx, ny } = this.targets.flowField.getGridSize();
    if (nx <= 0 || ny <= 0) return null;
    const cx = Math.round(x);
    const cy = Math.round(y);
    if (cx < 0 || cx >= nx || cy < 0 || cy >= ny) return null;

    const idx = cy * nx + cx;
    const ff = this.targets.flowField;
    const flow = ff.getFlowData();
    const elev = ff.getElevationData();
    const moistBytes = this.targets.terrainMesh.getMoistureBytes();
    const fOff = idx * 4;
    const waterDepthM = flow[fOff] ?? 0;
    const velXMs = flow[fOff + 1] ?? 0;
    const velYMs = flow[fOff + 2] ?? 0;
    const speedMs = flow[fOff + 3] ?? 0;

    return {
      cellX: cx,
      cellY: cy,
      elevationM: elev[idx] ?? 0,
      waterDepthM,
      velXMs,
      velYMs,
      speedMs,
      surfaceMoisture: (moistBytes[idx] ?? 0) / 255,
      channelMask: (ff.getChannelMaskData()[idx] ?? 0) / 255,
      landuseId: ff.getLanduseData()[idx] ?? 0,
      topSoilMaterialId: ff.getTopSoilMaterialData()[idx] ?? 0,
      overlayScalar: ff.hasOverlayData() ? (ff.getOverlayData()[idx] ?? null) : null,
      bedrockDepthM: ff.hasBedrockData() ? (ff.getBedrockDepthData()[idx] ?? null) : null,
    };
  }

  dispose(): void {
    for (const plugin of this.plugins.values()) plugin.dispose();
    this.plugins.clear();
  }
}
