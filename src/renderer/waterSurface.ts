import * as THREE from 'three';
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
import { type TerrainLightingConfig } from './terrainMesh';
import { packFlowTextureData, type WaterFlowPackSummary } from './waterMath';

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

function makeFloatDataTex(data: Float32Array, nx: number, ny: number, format: THREE.PixelFormat): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, nx, ny, format, THREE.FloatType);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.flipY = false;
  tex.generateMipmaps = false;
  return tex;
}

/**
 * Watertight chunked 3D water surface layer registered as a RendererLayerPlugin on SceneManager:
 * - Exact cell-center grid alignment and LOD parity with TerrainMesh
 * - Beer-Lambert turbidity, flow-velocity-advected foam, quality-gated Fresnel reflections, dry-cell discard
 */
export class WaterSurface implements RendererLayerPlugin {
  readonly id = WATER_SURFACE_PLUGIN_ID;
  readonly group = new THREE.Group();

  private metrics: TerrainGridMetrics | null = null;
  private quality: QualityPresetConfig = getQualityPreset('pi5');
  private lastTerrainRevision = -1;
  private lastLighting: TerrainLightingConfig | null = null;
  private elevation = new Float32Array(0);
  private flowRgba = new Float32Array(0);
  private boundDepthHeadroomM = 0;

  private elevationTex: THREE.DataTexture | null = null;
  private flowTex: THREE.DataTexture | null = null;
  private material: THREE.ShaderMaterial | null = null;
  private chunks: WaterChunkNode[] = [];
  private lastFlowSummary: WaterFlowPackSummary = { wetCellCount: 0, maxDepthM: 0, maxSpeedMs: 0 };
  private lastLodCounts: [number, number, number] = [0, 0, 0];
  private animTimeSec = 0;
  private lastSimTimeSec: number | null = null;

  constructor() { this.group.name = 'HydroSimWaterSurfaceGroup'; }

  getMetrics(): TerrainGridMetrics | null { return this.metrics; }
  getMaterial(): THREE.ShaderMaterial | null { return this.material; }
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
    const gridChanged =
      !this.metrics ||
      this.metrics.nx !== frame.nx ||
      this.metrics.ny !== frame.ny ||
      this.metrics.dx !== frame.dx;

    if (gridChanged) this.rebuildGrid(frame.nx, frame.ny, frame.dx);

    const metrics = this.metrics!;
    const cellCount = metrics.nx * metrics.ny;
    let needsBoundsSync = gridChanged;

    if (frame.elevation && frame.elevation.length === cellCount) {
      if (gridChanged || frame.terrainRevision !== this.lastTerrainRevision) {
        this.elevation.set(frame.elevation);
        this.elevationTex!.needsUpdate = true;
        this.lastTerrainRevision = frame.terrainRevision;
        needsBoundsSync = true;
      }
    }

    this.lastFlowSummary = packFlowTextureData(frame.waterDepth, frame.velX, frame.velY, this.flowRgba);
    this.flowTex!.needsUpdate = true;

    if (this.lastSimTimeSec !== null) {
      const simDelta = frame.simTimeSec - this.lastSimTimeSec;
      if (simDelta > 0) this.animTimeSec += Math.min(0.25, simDelta);
    }
    this.lastSimTimeSec = frame.simTimeSec;
    if (this.material) this.material.uniforms.uTime!.value = this.animTimeSec;

    if (needsBoundsSync || this.lastFlowSummary.maxDepthM > this.boundDepthHeadroomM) {
      this.boundDepthHeadroomM = Math.max(0.5, this.lastFlowSummary.maxDepthM * 1.25 + 0.5);
      this.syncWaterChunkVolumes();
    }
  }

  setQualityPreset(preset: QualityPresetConfig): void {
    this.quality = preset;
    if (!this.material) return;
    this.material.uniforms.uReflectionsEnabled!.value = preset.waterReflections ? 1.0 : 0.0;
    this.material.uniforms.uDetailStrength!.value = preset.detailNoiseStrength;
  }

  setLighting(cfg: TerrainLightingConfig): void {
    this.lastLighting = cfg;
    if (!this.material) return;
    const u = this.material.uniforms;
    (u.uSunDirection!.value as THREE.Vector3).copy(cfg.sunDirection).normalize();
    (u.uSunColor!.value as THREE.Color).copy(cfg.sunColor);
    (u.uSkyColor!.value as THREE.Color).copy(cfg.skyColor);
    (u.uGroundColor!.value as THREE.Color).copy(cfg.groundColor);
    (u.uFogColor!.value as THREE.Color).copy(cfg.fogColor);
    (u.uFogRange!.value as THREE.Vector2).set(cfg.fogNear, cfg.fogFar);
  }

  update(cameraPosition: readonly [number, number, number]): void {
    if (this.lastFlowSummary.wetCellCount > 0) {
      this.animTimeSec += 1 / 60;
      if (this.material) this.material.uniforms.uTime!.value = this.animTimeSec;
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
        chunk.currentLod = lod;
      }
      counts[lod]++;
    }
    this.lastLodCounts = counts;
  }

  private rebuildGrid(nx: number, ny: number, dx: number): void {
    this.disposeGpuResources();
    this.metrics = createTerrainGridMetrics(nx, ny, dx, 1.0);
    this.lastTerrainRevision = -1;
    this.boundDepthHeadroomM = 0.5;
    this.lastSimTimeSec = null;

    const cellCount = nx * ny;
    this.elevation = new Float32Array(cellCount);
    this.flowRgba = new Float32Array(cellCount * 4);
    this.elevationTex = makeFloatDataTex(this.elevation, nx, ny, THREE.RedFormat);
    this.flowTex = makeFloatDataTex(this.flowRgba, nx, ny, THREE.RGBAFormat);

    this.material = createWaterShaderMaterial({
      elevationTex: this.elevationTex,
      flowTex: this.flowTex,
      nx, ny, dx,
      verticalExaggeration: this.metrics.verticalExaggeration,
      reflectionsEnabled: this.quality.waterReflections,
      detailStrength: this.quality.detailNoiseStrength,
    });
    if (this.lastLighting) this.setLighting(this.lastLighting);

    const partitions = computeChunkPartitions(this.metrics, DEFAULT_CHUNK_CELLS);
    this.chunks = partitions.map((bounds) => {
      const { geometry, lodIndices } = buildChunkGeometry(bounds, this.metrics!);
      const mesh = new THREE.Mesh(geometry, this.material!);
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
    syncChunkGeometryVolumes(this.chunks, this.elevation, this.metrics);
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
    this.material?.dispose(); this.material = null;
    this.elevationTex?.dispose(); this.elevationTex = null;
    this.flowTex?.dispose(); this.flowTex = null;
  }

  dispose(): void {
    this.disposeGpuResources();
    this.metrics = null;
    this.lastTerrainRevision = -1;
    this.lastLodCounts = [0, 0, 0];
  }
}
