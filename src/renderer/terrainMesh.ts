import * as THREE from 'three';
import { type ColumnRect } from '../core/inspect/columnTypes';
import { FlowFieldTextures } from './flowFieldTextures';
import { type MapLayerMode } from './mapLayers';
import { type QualityPresetConfig, type RenderFrameTransfer } from './rendererContracts';
import { createTerrainShaderMaterial } from './shaders/terrainShader.glsl';
import {
  buildChunkGeometry, computeChunkPartitions, DEFAULT_CHUNK_CELLS, selectChunkLod,
  syncChunkGeometryVolumes, type TerrainChunkBounds, type TerrainLodLevel,
} from './terrainChunks';
import {
  applyTerrainAnimTimeUniform, applyTerrainHoverUniforms, applyTerrainLightingUniforms,
  applyTerrainMapLayerUniform, applyTerrainOverlayFlagsUniforms, applyTerrainQualityUniforms,
  applyTerrainSelectionRectUniform, makeTerrainDataTex, type TerrainLightingConfig,
} from './terrainMaterialBindings';
import {
  OUTSIDE_MAP_LANDUSE, bakeTerrainBaseColorRgba, clamp01, createTerrainGridMetrics, type TerrainGridMetrics,
} from './terrainMath';
import { raycastHeightfieldCell } from './terrainRaycast';
import { buildChunkSkirtGeometry, encodeSnowSweByte, syncSkirtGeometryVolumes } from './terrainSkirts';

export { type TerrainLightingConfig } from './terrainMaterialBindings';

interface TerrainChunkNode {
  readonly bounds: TerrainChunkBounds;
  readonly mesh: THREE.Mesh;
  readonly geometry: THREE.BufferGeometry;
  readonly lodIndices: readonly [THREE.BufferAttribute, THREE.BufferAttribute, THREE.BufferAttribute];
  readonly skirtMesh: THREE.Mesh;
  readonly skirtGeometry: THREE.BufferGeometry;
  readonly skirtLodIndices: readonly [THREE.BufferAttribute, THREE.BufferAttribute, THREE.BufferAttribute];
  readonly skirtDepthM: number;
  currentLod: TerrainLodLevel;
}

export interface TerrainLodSummary {
  readonly chunkCount: number;
  readonly lodCounts: [number, number, number];
}

/**
 * Smooth height-displaced chunked 3D terrain mesh with WebGL2 R32F displacement,
 * analytical normals, per-chunk frustum culling + LOD skirts, live wet-film, moisture & snowpack tinting.
 */
export class TerrainMesh {
  readonly group = new THREE.Group();
  private readonly flowField: FlowFieldTextures;
  private readonly ownsFlowField: boolean;

  private metrics: TerrainGridMetrics | null = null;
  private lastTerrainRevision = -1;
  private landuse = new Uint8Array(0);
  private baseColorRgba = new Uint8Array(0);
  private moistureBytes = new Uint8Array(0);
  private snowBytes = new Uint8Array(0);
  private minZ = 0;
  private maxZ = 0;

  private baseColorTex: THREE.DataTexture | null = null;
  private moistureTex: THREE.DataTexture | null = null;
  private snowTex: THREE.DataTexture | null = null;
  private material: THREE.ShaderMaterial | null = null;
  private chunks: TerrainChunkNode[] = [];
  private detailNoiseStrength = 0.8;
  private mapLayerMode: MapLayerMode = 'realistic';
  private selectionRect: ColumnRect | null = null;
  private lastLighting: TerrainLightingConfig | null = null;

  constructor(sharedFlowField?: FlowFieldTextures) {
    this.group.name = 'HydroSimTerrainGroup';
    this.ownsFlowField = !sharedFlowField;
    this.flowField = sharedFlowField ?? new FlowFieldTextures();
  }

  getMetrics(): TerrainGridMetrics | null { return this.metrics; }
  getChunkCount(): number { return this.chunks.length; }
  getElevationData(): Float32Array { return this.flowField.getElevationData(); }
  getMoistureBytes(): Uint8Array { return this.moistureBytes; }
  getSnowTextureData(): Uint8Array { return this.snowBytes; }
  getElevationBounds(): { readonly minZ: number; readonly maxZ: number } { return { minZ: this.minZ, maxZ: this.maxZ }; }

  /** Ingests a RenderFrameTransfer, rebuilding chunks on grid resize and updating live moisture, film & snow. */
  updateFromFrame(frame: RenderFrameTransfer): boolean {
    const flowUpdate = this.flowField.updateFromFrame(frame);
    const gridChanged =
      flowUpdate.gridChanged || !this.metrics ||
      this.metrics.nx !== frame.nx || this.metrics.ny !== frame.ny || this.metrics.dx !== frame.dx;
    if (gridChanged) this.rebuildGrid(frame.nx, frame.ny, frame.dx);

    const metrics = this.metrics!;
    const cellCount = metrics.nx * metrics.ny;
    let terrainUpdated = gridChanged;

    if (frame.elevation && frame.elevation.length === cellCount) {
      if (gridChanged || frame.terrainRevision !== this.lastTerrainRevision) {
        if (frame.landuse && frame.landuse.length === cellCount) this.landuse.set(frame.landuse);
        const elev = this.flowField.getElevationData();
        const range = bakeTerrainBaseColorRgba(elev, this.landuse, metrics, this.baseColorRgba);
        this.minZ = range.minZ;
        this.maxZ = range.maxZ;
        this.baseColorTex!.needsUpdate = true;
        syncChunkGeometryVolumes(this.chunks, elev, metrics);
        syncSkirtGeometryVolumes(this.chunks);
        this.lastTerrainRevision = frame.terrainRevision;
        terrainUpdated = true;
      }
    }

    const srcMoisture = frame.surfaceMoisture;
    const nMoist = Math.min(cellCount, srcMoisture.length);
    for (let i = 0; i < nMoist; i++) this.moistureBytes[i] = Math.round(clamp01(srcMoisture[i]!) * 255);
    this.moistureTex!.needsUpdate = true;

    const srcSnow = frame.snowSwe;
    if (srcSnow && srcSnow.length >= cellCount) {
      for (let i = 0; i < cellCount; i++) this.snowBytes[i] = encodeSnowSweByte(srcSnow[i]!);
    } else {
      this.snowBytes.fill(0);
    }
    this.snowTex!.needsUpdate = true;
    applyTerrainOverlayFlagsUniforms(this.material, this.flowField.hasOverlayData(), this.flowField.hasBedrockData());
    return terrainUpdated;
  }

  /** Selects per-chunk LOD index buffers (surface + perimeter skirts) from camera distance. */
  updateLod(cameraPosition: THREE.Vector3, quality: QualityPresetConfig): TerrainLodSummary {
    const counts: [number, number, number] = [0, 0, 0];
    for (const chunk of this.chunks) {
      const b = chunk.bounds;
      const distCenter = Math.hypot(cameraPosition.x - b.centerX, cameraPosition.y - b.centerY, cameraPosition.z - b.centerZ);
      const distEdge = Math.max(0, distCenter - b.radius);
      const spanM = Math.max(b.maxX - b.minX, b.maxZ - b.minZ);
      const lod = selectChunkLod(distEdge, spanM, quality.lodDistanceMultipliers);
      if (lod !== chunk.currentLod) {
        chunk.geometry.setIndex(chunk.lodIndices[lod]);
        chunk.skirtGeometry.setIndex(chunk.skirtLodIndices[lod]);
        chunk.currentLod = lod;
      }
      counts[lod]++;
    }
    return { chunkCount: this.chunks.length, lodCounts: counts };
  }

  setAnimTime(animTimeSec: number): void { applyTerrainAnimTimeUniform(this.material, animTimeSec); }
  getMapLayerMode(): MapLayerMode { return this.mapLayerMode; }
  setMapLayerMode(mode: MapLayerMode): void {
    this.mapLayerMode = mode;
    applyTerrainMapLayerUniform(this.material, mode);
  }

  setQualityPreset(quality: QualityPresetConfig): void {
    this.detailNoiseStrength = quality.detailNoiseStrength;
    applyTerrainQualityUniforms(this.material, quality);
  }

  setLighting(cfg: TerrainLightingConfig): void {
    this.lastLighting = cfg;
    applyTerrainLightingUniforms(this.material, cfg);
  }

  setHoveredCell(cell: readonly [number, number] | null, brushRadiusCells = 0.5): void {
    applyTerrainHoverUniforms(this.material, cell, brushRadiusCells);
  }

  setSelectionRect(rect: ColumnRect | null): void {
    this.selectionRect = rect;
    applyTerrainSelectionRectUniform(this.material, rect);
  }

  raycastWorldRay(origin: THREE.Vector3, direction: THREE.Vector3): [number, number] | null {
    if (!this.metrics || this.chunks.length === 0) return null;
    const hit = raycastHeightfieldCell(
      [origin.x, origin.y, origin.z], [direction.x, direction.y, direction.z],
      this.flowField.getElevationData(), this.metrics, this.chunks.map((c) => c.bounds),
    );
    if (!hit) return null;
    const [cx, cy] = hit.cell; // outside a free map shape → nothing to pick (Session 25.1)
    return this.landuse[cy * this.metrics.nx + cx] === OUTSIDE_MAP_LANDUSE ? null : hit.cell;
  }

  private rebuildGrid(nx: number, ny: number, dx: number): void {
    this.disposeGpuResources();
    this.metrics = createTerrainGridMetrics(nx, ny, dx, 1.0);
    this.lastTerrainRevision = -1;

    const cellCount = nx * ny;
    this.landuse = new Uint8Array(cellCount);
    this.baseColorRgba = new Uint8Array(cellCount * 4);
    this.moistureBytes = new Uint8Array(cellCount);
    this.snowBytes = new Uint8Array(cellCount);

    this.baseColorTex = makeTerrainDataTex(this.baseColorRgba, nx, ny, THREE.RGBAFormat, THREE.UnsignedByteType, true);
    this.moistureTex = makeTerrainDataTex(this.moistureBytes, nx, ny, THREE.RedFormat, THREE.UnsignedByteType, true);
    this.snowTex = makeTerrainDataTex(this.snowBytes, nx, ny, THREE.RedFormat, THREE.UnsignedByteType, true);

    this.material = createTerrainShaderMaterial({
      elevationTex: this.flowField.getElevationTex()!,
      baseColorTex: this.baseColorTex,
      moistureTex: this.moistureTex,
      snowTex: this.snowTex,
      flowTex: this.flowField.getFlowTex()!,
      overlayTex: this.flowField.getOverlayTex()!,
      bedrockTex: this.flowField.getBedrockTex()!,
      nx, ny, dx, verticalExaggeration: this.metrics.verticalExaggeration,
      detailNoiseStrength: this.detailNoiseStrength,
      mapLayerMode: this.mapLayerMode,
    });
    if (this.lastLighting) applyTerrainLightingUniforms(this.material, this.lastLighting);
    applyTerrainSelectionRectUniform(this.material, this.selectionRect);

    const partitions = computeChunkPartitions(this.metrics, DEFAULT_CHUNK_CELLS);
    this.chunks = partitions.map((bounds) => {
      const { geometry, lodIndices } = buildChunkGeometry(bounds, this.metrics!);
      const skirt = buildChunkSkirtGeometry(bounds, this.metrics!);
      const mesh = new THREE.Mesh(geometry, this.material!);
      mesh.name = `TerrainChunk_${bounds.chunkX}_${bounds.chunkY}`;
      mesh.frustumCulled = true;
      const skirtMesh = new THREE.Mesh(skirt.geometry, this.material!);
      skirtMesh.name = `TerrainSkirt_${bounds.chunkX}_${bounds.chunkY}`;
      skirtMesh.frustumCulled = true;
      mesh.add(skirtMesh);
      this.group.add(mesh);
      return {
        bounds, mesh, geometry, lodIndices, skirtMesh,
        skirtGeometry: skirt.geometry, skirtLodIndices: skirt.lodIndices, skirtDepthM: skirt.skirtDepthM,
        currentLod: 0,
      };
    });
    syncChunkGeometryVolumes(this.chunks, this.flowField.getElevationData(), this.metrics);
    syncSkirtGeometryVolumes(this.chunks);
  }

  private disposeGpuResources(): void {
    for (const chunk of this.chunks) {
      chunk.mesh.remove(chunk.skirtMesh);
      this.group.remove(chunk.mesh);
      chunk.geometry.dispose();
      chunk.skirtGeometry.dispose();
    }
    this.chunks = [];
    this.material?.dispose(); this.material = null;
    this.baseColorTex?.dispose(); this.baseColorTex = null;
    this.moistureTex?.dispose(); this.moistureTex = null;
    this.snowTex?.dispose(); this.snowTex = null;
  }

  dispose(): void {
    this.disposeGpuResources();
    if (this.ownsFlowField) this.flowField.dispose();
    this.metrics = null;
    this.lastTerrainRevision = -1;
  }
}
