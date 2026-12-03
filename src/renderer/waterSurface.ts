import * as THREE from 'three';
import { FlowFieldTextures } from './flowFieldTextures';
import { type MapLayerMode } from './mapLayers';
import {
  getQualityPreset,
  type QualityPresetConfig,
  type RendererLayerPlugin,
  type RenderFrameTransfer,
} from './rendererContracts';
import {
  buildChunkGeometry,
  computeChunkPartitions,
  DEFAULT_CHUNK_CELLS,
  selectChunkLod,
} from './terrainChunks';
import { createTerrainGridMetrics, type TerrainGridMetrics } from './terrainMath';
import { type TerrainLightingConfig } from './terrainMaterialBindings';
import {
  applyWaterMaterialsLighting,
  applyWaterMaterialsMapLayer,
  applyWaterMaterialsQuality,
  applyWaterMaterialsTime,
  createWaterLodMaterials,
  disposeWaterLodMaterials,
  syncWaterChunkHeadroomVolumes,
  type WaterChunkNode,
  type WaterLodMaterialTriple,
} from './waterLodMaterials';
import { type WaterFlowPackSummary } from './waterMath';

export { packFlowTextureData, type WaterFlowPackSummary } from './waterMath';

export const WATER_SURFACE_PLUGIN_ID = 'water-surface' as const;

export interface WaterSurfaceStats extends WaterFlowPackSummary {
  readonly chunkCount: number;
  readonly lodCounts: [number, number, number];
  readonly reflectionsEnabled: boolean;
  readonly animTimeSec: number;
}

/**
 * Watertight chunked 3D water surface layer registered as a RendererLayerPlugin on SceneManager:
 * - Consumes shared FlowFieldTextures (elevation, RGBA32F flow, LOD max-mips, channel/barrier masks,
 *   tileable 128² RG8 noise, 16x1 substrate turbidity palette, one-shot topSoil & landuse)
 * - Quality-tiered #define GLSL shaders, flow-map streaks, substrate turbidity & Waterways layer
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

  private lodMaterials: WaterLodMaterialTriple | null = null;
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
    applyWaterMaterialsTime(this.lodMaterials, this.animTimeSec);

    if (gridChanged || update.terrainUpdated || this.lastFlowSummary.maxDepthM > this.boundDepthHeadroomM) {
      this.boundDepthHeadroomM = Math.max(0.5, this.lastFlowSummary.maxDepthM * 1.25 + 0.5);
      if (this.metrics) {
        syncWaterChunkHeadroomVolumes(this.chunks, this.flowField.getElevationData(), this.metrics, this.boundDepthHeadroomM);
      }
    }
  }

  setMapLayerMode(mode: MapLayerMode): void {
    this.mapLayerMode = mode;
    applyWaterMaterialsMapLayer(this.lodMaterials, mode);
  }

  setQualityPreset(preset: QualityPresetConfig): void {
    const tierChanged = this.quality.id !== preset.id;
    this.quality = preset;
    if (!this.lodMaterials || !this.metrics) return;
    if (tierChanged) {
      this.rebuildLodMaterials();
      return;
    }
    applyWaterMaterialsQuality(this.lodMaterials, preset);
  }

  setLighting(cfg: TerrainLightingConfig): void {
    this.lastLighting = cfg;
    applyWaterMaterialsLighting(this.lodMaterials, cfg);
  }

  update(cameraPosition: readonly [number, number, number]): void {
    if (this.lastFlowSummary.wetCellCount > 0) {
      this.animTimeSec += 1 / 60;
      applyWaterMaterialsTime(this.lodMaterials, this.animTimeSec);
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

  private rebuildLodMaterials(): void {
    const prev = this.lodMaterials;
    this.lodMaterials = createWaterLodMaterials(this.flowField, this.metrics!, this.quality, this.mapLayerMode);
    if (this.lastLighting) applyWaterMaterialsLighting(this.lodMaterials, this.lastLighting);
    applyWaterMaterialsTime(this.lodMaterials, this.animTimeSec);
    for (const chunk of this.chunks) chunk.mesh.material = this.lodMaterials[chunk.currentLod];
    disposeWaterLodMaterials(prev);
  }

  private rebuildGrid(nx: number, ny: number, dx: number): void {
    this.disposeGpuResources();
    this.metrics = createTerrainGridMetrics(nx, ny, dx, 1.0);
    this.boundDepthHeadroomM = 0.5;
    this.lastSimTimeSec = null;

    this.lodMaterials = createWaterLodMaterials(this.flowField, this.metrics, this.quality, this.mapLayerMode);
    if (this.lastLighting) applyWaterMaterialsLighting(this.lodMaterials, this.lastLighting);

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
    syncWaterChunkHeadroomVolumes(this.chunks, this.flowField.getElevationData(), this.metrics, this.boundDepthHeadroomM);
  }

  private disposeGpuResources(): void {
    for (const chunk of this.chunks) { this.group.remove(chunk.mesh); chunk.geometry.dispose(); }
    this.chunks = [];
    disposeWaterLodMaterials(this.lodMaterials);
    this.lodMaterials = null;
  }

  dispose(): void {
    this.disposeGpuResources();
    if (this.ownsFlowField) this.flowField.dispose();
    this.metrics = null;
    this.lastLodCounts = [0, 0, 0];
  }
}
