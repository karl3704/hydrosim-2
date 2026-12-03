import * as THREE from 'three';
import { type QualityPresetConfig, type RenderFrameTransfer } from './rendererContracts';
import { createTerrainShaderMaterial } from './shaders/terrainShader.glsl';
import {
  buildChunkGeometry, computeChunkPartitions, DEFAULT_CHUNK_CELLS, selectChunkLod,
  syncChunkGeometryVolumes, type TerrainChunkBounds, type TerrainLodLevel,
} from './terrainChunks';
import {
  bakeTerrainBaseColorRgba, clamp01, createTerrainGridMetrics, type TerrainGridMetrics,
} from './terrainMath';
import { raycastHeightfieldCell } from './terrainRaycast';
import { buildChunkSkirtGeometry, encodeSnowSweByte, syncSkirtGeometryVolumes } from './terrainSkirts';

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

export interface TerrainLightingConfig {
  readonly sunDirection: THREE.Vector3;
  readonly sunColor: THREE.Color;
  readonly skyColor: THREE.Color;
  readonly groundColor: THREE.Color;
  readonly fogColor: THREE.Color;
  readonly fogNear: number;
  readonly fogFar: number;
}

function makeDataTex(
  data: Float32Array | Uint8Array, nx: number, ny: number,
  format: THREE.PixelFormat, type: THREE.TextureDataType, linear: boolean,
): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, nx, ny, format, type);
  tex.minFilter = linear ? THREE.LinearFilter : THREE.NearestFilter;
  tex.magFilter = linear ? THREE.LinearFilter : THREE.NearestFilter;
  tex.flipY = false;
  tex.generateMipmaps = false;
  return tex;
}

/**
 * Smooth height-displaced chunked 3D terrain mesh with WebGL2 R32F displacement,
 * analytical normals, per-chunk frustum culling + LOD skirts, live moisture & snowpack tinting.
 */
export class TerrainMesh {
  readonly group = new THREE.Group();
  private metrics: TerrainGridMetrics | null = null;
  private lastTerrainRevision = -1;
  private elevation = new Float32Array(0);
  private landuse = new Uint8Array(0);
  private baseColorRgba = new Uint8Array(0);
  private moistureBytes = new Uint8Array(0);
  private snowBytes = new Uint8Array(0);
  private minZ = 0;
  private maxZ = 0;

  private elevationTex: THREE.DataTexture | null = null;
  private baseColorTex: THREE.DataTexture | null = null;
  private moistureTex: THREE.DataTexture | null = null;
  private snowTex: THREE.DataTexture | null = null;
  private material: THREE.ShaderMaterial | null = null;
  private chunks: TerrainChunkNode[] = [];
  private detailNoiseStrength = 0.8;

  constructor() { this.group.name = 'HydroSimTerrainGroup'; }

  getMetrics(): TerrainGridMetrics | null { return this.metrics; }
  getChunkCount(): number { return this.chunks.length; }
  getElevationData(): Float32Array { return this.elevation; }
  getSnowTextureData(): Uint8Array { return this.snowBytes; }
  getElevationBounds(): { readonly minZ: number; readonly maxZ: number } { return { minZ: this.minZ, maxZ: this.maxZ }; }

  /** Ingests a RenderFrameTransfer, rebuilding chunks on grid resize and updating live moisture + snow. */
  updateFromFrame(frame: RenderFrameTransfer): boolean {
    const gridChanged =
      !this.metrics || this.metrics.nx !== frame.nx || this.metrics.ny !== frame.ny || this.metrics.dx !== frame.dx;
    if (gridChanged) this.rebuildGrid(frame.nx, frame.ny, frame.dx);

    const metrics = this.metrics!;
    const cellCount = metrics.nx * metrics.ny;
    let terrainUpdated = gridChanged;

    if (frame.elevation && frame.elevation.length === cellCount) {
      if (gridChanged || frame.terrainRevision !== this.lastTerrainRevision) {
        this.elevation.set(frame.elevation);
        if (frame.landuse && frame.landuse.length === cellCount) this.landuse.set(frame.landuse);
        const range = bakeTerrainBaseColorRgba(this.elevation, this.landuse, metrics, this.baseColorRgba);
        this.minZ = range.minZ;
        this.maxZ = range.maxZ;
        this.elevationTex!.needsUpdate = true;
        this.baseColorTex!.needsUpdate = true;
        syncChunkGeometryVolumes(this.chunks, this.elevation, metrics);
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

  setQualityPreset(quality: QualityPresetConfig): void {
    this.detailNoiseStrength = quality.detailNoiseStrength;
    if (this.material) this.material.uniforms.uDetailNoiseStrength!.value = quality.detailNoiseStrength;
  }

  setLighting(cfg: TerrainLightingConfig): void {
    if (!this.material) return;
    const u = this.material.uniforms;
    (u.uSunDirection!.value as THREE.Vector3).copy(cfg.sunDirection).normalize();
    (u.uSunColor!.value as THREE.Color).copy(cfg.sunColor);
    (u.uSkyColor!.value as THREE.Color).copy(cfg.skyColor);
    (u.uGroundColor!.value as THREE.Color).copy(cfg.groundColor);
    (u.uFogColor!.value as THREE.Color).copy(cfg.fogColor);
    (u.uFogRange!.value as THREE.Vector2).set(cfg.fogNear, cfg.fogFar);
  }

  setHoveredCell(cell: readonly [number, number] | null, brushRadiusCells = 0.5): void {
    if (!this.material) return;
    const u = this.material.uniforms;
    if (cell) {
      (u.uHoveredCell!.value as THREE.Vector2).set(cell[0], cell[1]);
      u.uHasHoveredCell!.value = 1.0;
      u.uBrushRadius!.value = Math.max(0.5, brushRadiusCells);
    } else {
      u.uHasHoveredCell!.value = 0.0;
    }
  }

  raycastWorldRay(origin: THREE.Vector3, direction: THREE.Vector3): [number, number] | null {
    if (!this.metrics || this.chunks.length === 0) return null;
    const hit = raycastHeightfieldCell(
      [origin.x, origin.y, origin.z], [direction.x, direction.y, direction.z],
      this.elevation, this.metrics, this.chunks.map((c) => c.bounds),
    );
    return hit ? hit.cell : null;
  }

  private rebuildGrid(nx: number, ny: number, dx: number): void {
    this.disposeGpuResources();
    this.metrics = createTerrainGridMetrics(nx, ny, dx, 1.0);
    this.lastTerrainRevision = -1;

    const cellCount = nx * ny;
    this.elevation = new Float32Array(cellCount);
    this.landuse = new Uint8Array(cellCount);
    this.baseColorRgba = new Uint8Array(cellCount * 4);
    this.moistureBytes = new Uint8Array(cellCount);
    this.snowBytes = new Uint8Array(cellCount);

    this.elevationTex = makeDataTex(this.elevation, nx, ny, THREE.RedFormat, THREE.FloatType, false);
    this.baseColorTex = makeDataTex(this.baseColorRgba, nx, ny, THREE.RGBAFormat, THREE.UnsignedByteType, true);
    this.moistureTex = makeDataTex(this.moistureBytes, nx, ny, THREE.RedFormat, THREE.UnsignedByteType, true);
    this.snowTex = makeDataTex(this.snowBytes, nx, ny, THREE.RedFormat, THREE.UnsignedByteType, true);

    this.material = createTerrainShaderMaterial({
      elevationTex: this.elevationTex, baseColorTex: this.baseColorTex,
      moistureTex: this.moistureTex, snowTex: this.snowTex,
      nx, ny, dx, verticalExaggeration: this.metrics.verticalExaggeration,
      detailNoiseStrength: this.detailNoiseStrength,
    });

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
    syncChunkGeometryVolumes(this.chunks, this.elevation, this.metrics);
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
    this.elevationTex?.dispose(); this.elevationTex = null;
    this.baseColorTex?.dispose(); this.baseColorTex = null;
    this.moistureTex?.dispose(); this.moistureTex = null;
    this.snowTex?.dispose(); this.snowTex = null;
  }

  dispose(): void {
    this.disposeGpuResources();
    this.metrics = null;
    this.lastTerrainRevision = -1;
  }
}
