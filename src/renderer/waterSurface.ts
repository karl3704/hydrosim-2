import * as THREE from 'three';
import { FlowFieldTextures } from './flowFieldTextures';
import { mapLayerModeToUniform, type MapLayerMode } from './mapLayers';
import {
  getQualityPreset,
  type QualityPresetConfig,
  type RendererLayerPlugin,
  type RenderFrameTransfer,
} from './rendererContracts';
import { createWaterShaderMaterial } from './shaders/waterShader.glsl';
import {
  buildChunkGeometry,
  computeChunkPartitions,
  DEFAULT_CHUNK_CELLS,
  selectChunkLod,
  syncChunkGeometryVolumes,
  type TerrainChunkBounds,
  type TerrainLodLevel,
} from './terrainChunks';
import { createTerrainGridMetrics, type TerrainGridMetrics } from './terrainMath';
import { type TerrainLightingConfig } from './terrainMaterialBindings';
import { type WaterFlowPackSummary } from './waterMath';

export { packFlowTextureData, type WaterFlowPackSummary } from './waterMath';

export const WATER_SURFACE_PLUGIN_ID = 'water-surface' as const;

export interface WaterSurfaceStats extends WaterFlowPackSummary {
  readonly chunkCount: number;
  readonly lodCounts: [number, number, number];
  readonly reflectionsEnabled: boolean;
  readonly animTimeSec: number;
}

interface WaterChunkNode {
  readonly bounds: TerrainChunkBounds;
  readonly mesh: THREE.Mesh;
  readonly geometry: THREE.BufferGeometry;
  readonly lodIndices: readonly [THREE.BufferAttribute, THREE.BufferAttribute, THREE.BufferAttribute];
  currentLod: TerrainLodLevel;
}

/**
 * Watertight chunked 3D water surface layer registered as a RendererLayerPlugin on SceneManager:
 * - Consumes shared FlowFieldTextures (elevation, RGBA32F flow, LOD max-mips, channel/barrier masks,
 *   tileable 128² RG8 noise, 16x1 substrate turbidity palette, one-shot topSoil & landuse)
 * - Quality-tiered #define GLSL shaders, anisotropic flow streaks, substrate turbidity & Waterways layer
 */
export class WaterSurface implements RendererLayerPlugin {
  readonly id = WATER_SURFACE_PLUGIN_ID;
  readonly group = new THREE.Group();

  private readonly flowField: FlowFieldTextures;
  private readonly ownsFlowField: boolean;

  private metrics: TerrainGridMetrics | null = null;
  private quality: QualityPresetConfig = getQualityPreset('pi5');
  private mapLayerMode: MapLayerMode = 'realistic';
  private lastLighting: TerrainLightingConfig | null = null;
  private boundDepthHeadroomM = 0;

  private lodMaterials: [THREE.ShaderMaterial, THREE.ShaderMaterial, THREE.ShaderMaterial] | null = null;
  private chunks: WaterChunkNode[] = [];
  private lastFlowSummary: WaterFlowPackSummary = { wetCellCount: 0, maxDepthM: 0, maxSpeedMs: 0 };
  private lastLodCounts: [number, number, number] = [0, 0, 0];
  private animTimeSec = 0;
  private lastSimTimeSec: number | null = null;

  constructor(sharedFlowField?: FlowFieldTextures) {
    this.group.name = 'HydroSimWaterSurfaceGroup';
    this.ownsFlowField = !sharedFlowField;
    this.flowField = sharedFlowField ?? new FlowFieldTextures();
  }

  getMetrics(): TerrainGridMetrics | null { return this.metrics; }
  getMaterial(): THREE.ShaderMaterial | null { return this.lodMaterials ? this.lodMaterials[0] : null; }
  getAnimTimeSec(): number { return this.animTimeSec; }
  getMapLayerMode(): MapLayerMode { return this.mapLayerMode; }
  setVisible(visible: boolean): void { this.group.visible = visible; }

  getStats(): WaterSurfaceStats {
    return {
      chunkCount: this.chunks.length,
      lodCounts: [...this.lastLodCounts],
      wetCellCount: this.lastFlowSummary.wetCellCount,
      maxDepthM: this.lastFlowSummary.maxDepthM,
      maxSpeedMs: this.lastFlowSummary.maxSpeedMs,
      reflectionsEnabled: this.quality.waterReflections,
      animTimeSec: this.animTimeSec,
    };
  }

  applyFrame(frame: RenderFrameTransfer): void {
    const update = this.flowField.updateFromFrame(frame);
    const gridChanged =
      update.gridChanged ||
      !this.metrics ||
      this.metrics.nx !== frame.nx ||
      this.metrics.ny !== frame.ny ||
      this.metrics.dx !== frame.dx;

    if (gridChanged) this.rebuildGrid(frame.nx, frame.ny, frame.dx);

    this.lastFlowSummary = this.flowField.getLastFlowSummary();

    if (this.lastSimTimeSec !== null) {
      const simDelta = frame.simTimeSec - this.lastSimTimeSec;
      if (simDelta > 0) this.animTimeSec += Math.min(0.25, simDelta);
    }
    this.lastSimTimeSec = frame.simTimeSec;
    this.syncTimeUniform();

    if (gridChanged || update.terrainUpdated || this.lastFlowSummary.maxDepthM > this.boundDepthHeadroomM) {
      this.boundDepthHeadroomM = Math.max(0.5, this.lastFlowSummary.maxDepthM * 1.25 + 0.5);
      this.syncWaterChunkVolumes();
    }
  }

  setMapLayerMode(mode: MapLayerMode): void {
    this.mapLayerMode = mode;
    if (!this.lodMaterials) return;
    const uVal = mapLayerModeToUniform(mode);
    for (const mat of this.lodMaterials) mat.uniforms.uMapLayerMode!.value = uVal;
  }

  setQualityPreset(preset: QualityPresetConfig): void {
    const tierChanged = this.quality.id !== preset.id;
    this.quality = preset;
    if (!this.lodMaterials || !this.metrics) return;
    if (tierChanged) {
      this.rebuildLodMaterials();
      return;
    }
    for (const mat of this.lodMaterials) {
      mat.uniforms.uReflectionsEnabled!.value = preset.waterReflections ? 1.0 : 0.0;
      mat.uniforms.uDetailStrength!.value = preset.detailNoiseStrength;
    }
  }

  setLighting(cfg: TerrainLightingConfig): void {
    this.lastLighting = cfg;
    if (!this.lodMaterials) return;
    for (const mat of this.lodMaterials) {
      const u = mat.uniforms;
      (u.uSunDirection!.value as THREE.Vector3).copy(cfg.sunDirection).normalize();
      (u.uSunColor!.value as THREE.Color).copy(cfg.sunColor);
      (u.uSkyColor!.value as THREE.Color).copy(cfg.skyColor);
      (u.uGroundColor!.value as THREE.Color).copy(cfg.groundColor);
      (u.uFogColor!.value as THREE.Color).copy(cfg.fogColor);
      (u.uFogRange!.value as THREE.Vector2).set(cfg.fogNear, cfg.fogFar);
    }
  }

  update(cameraPosition: readonly [number, number, number]): void {
    if (this.lastFlowSummary.wetCellCount > 0) {
      this.animTimeSec += 1 / 60;
      this.syncTimeUniform();
    }
    const counts: [number, number, number] = [0, 0, 0];
    for (const chunk of this.chunks) {
      const b = chunk.bounds;
      const distCenter = Math.hypot(
        cameraPosition[0] - b.centerX,
        cameraPosition[1] - b.centerY,
        cameraPosition[2] - b.centerZ,
      );
      const distEdge = Math.max(0, distCenter - b.radius);
      const spanM = Math.max(b.maxX - b.minX, b.maxZ - b.minZ);
      const lod = selectChunkLod(distEdge, spanM, this.quality.lodDistanceMultipliers);
      if (lod !== chunk.currentLod) {
        chunk.geometry.setIndex(chunk.lodIndices[lod]);
        if (this.lodMaterials) chunk.mesh.material = this.lodMaterials[lod];
        chunk.currentLod = lod;
      }
      counts[lod]++;
    }
    this.lastLodCounts = counts;
  }

  private syncTimeUniform(): void {
    if (!this.lodMaterials) return;
    for (const mat of this.lodMaterials) mat.uniforms.uTime!.value = this.animTimeSec;
  }

  private createTierMaterials(): [THREE.ShaderMaterial, THREE.ShaderMaterial, THREE.ShaderMaterial] {
    const m = this.metrics!;
    const baseParams = {
      elevationTex: this.flowField.getElevationTex()!,
      flowTex: this.flowField.getFlowTex()!,
      depthMip1Tex: this.flowField.getDepthMip1Tex()!,
      depthMip2Tex: this.flowField.getDepthMip2Tex()!,
      channelMaskTex: this.flowField.getChannelMaskTex()!,
      barrierMaskTex: this.flowField.getBarrierMaskTex()!,
      noiseTex: this.flowField.getNoiseTex(),
      sedimentPaletteTex: this.flowField.getSedimentPaletteTex(),
      topSoilTex: this.flowField.getTopSoilTex()!,
      landuseTex: this.flowField.getLanduseTex()!,
      nx: m.nx, ny: m.ny, dx: m.dx,
      verticalExaggeration: m.verticalExaggeration,
      qualityPreset: this.quality.id,
      reflectionsEnabled: this.quality.waterReflections,
      detailStrength: this.quality.detailNoiseStrength,
      mapLayerMode: this.mapLayerMode,
    };
    return [
      createWaterShaderMaterial({ ...baseParams, lodLevel: 0 }),
      createWaterShaderMaterial({ ...baseParams, lodLevel: 1 }),
      createWaterShaderMaterial({ ...baseParams, lodLevel: 2 }),
    ];
  }

  private rebuildLodMaterials(): void {
    const prev = this.lodMaterials;
    this.lodMaterials = this.createTierMaterials();
    if (this.lastLighting) this.setLighting(this.lastLighting);
    this.syncTimeUniform();
    for (const chunk of this.chunks) chunk.mesh.material = this.lodMaterials[chunk.currentLod];
    if (prev) for (const mat of prev) mat.dispose();
  }

  private rebuildGrid(nx: number, ny: number, dx: number): void {
    this.disposeGpuResources();
    this.metrics = createTerrainGridMetrics(nx, ny, dx, 1.0);
    this.boundDepthHeadroomM = 0.5;
    this.lastSimTimeSec = null;

    this.lodMaterials = this.createTierMaterials();
    if (this.lastLighting) this.setLighting(this.lastLighting);

    const partitions = computeChunkPartitions(this.metrics, DEFAULT_CHUNK_CELLS);
    this.chunks = partitions.map((bounds) => {
      const { geometry, lodIndices } = buildChunkGeometry(bounds, this.metrics!);
      const mesh = new THREE.Mesh(geometry, this.lodMaterials![0]);
      mesh.name = `WaterChunk_${bounds.chunkX}_${bounds.chunkY}`;
      mesh.frustumCulled = true;
      mesh.renderOrder = 1;
      this.group.add(mesh);
      return { bounds, mesh, geometry, lodIndices, currentLod: 0 };
    });
    this.lastLodCounts = [this.chunks.length, 0, 0];
    this.syncWaterChunkVolumes();
  }

  private syncWaterChunkVolumes(): void {
    if (!this.metrics) return;
    syncChunkGeometryVolumes(this.chunks, this.flowField.getElevationData(), this.metrics);
    const padY = this.boundDepthHeadroomM * this.metrics.verticalExaggeration;
    for (const chunk of this.chunks) {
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

  private disposeGpuResources(): void {
    for (const chunk of this.chunks) { this.group.remove(chunk.mesh); chunk.geometry.dispose(); }
    this.chunks = [];
    if (this.lodMaterials) {
      for (const mat of this.lodMaterials) mat.dispose();
      this.lodMaterials = null;
    }
  }

  dispose(): void {
    this.disposeGpuResources();
    if (this.ownsFlowField) this.flowField.dispose();
    this.metrics = null;
    this.lastLodCounts = [0, 0, 0];
  }
}
