import * as THREE from 'three';
import {
  buildGeologyCurtainGeometry,
  clampCurtainExaggeration,
  DEFAULT_CURTAIN_EXAGGERATION,
  updateGeologyCurtainElevations,
} from './geologyCurtainGeometry';
import { type QualityPresetConfig, type RendererLayerPlugin, type RenderFrameTransfer } from './rendererContracts';
import { createGeologyCurtainMaterial } from './shaders/geologyCurtainShader.glsl';
import { createTerrainGridMetrics, type TerrainGridMetrics } from './terrainMath';
import { type TerrainLightingConfig } from './terrainMesh';

export {
  buildGeologyCurtainGeometry,
  clampCurtainExaggeration,
  computeCurtainBaseY,
  computeCurtainColumnBottomY,
  computeCurtainEdgeLayouts,
  computeCurtainSkirtDepthM,
  DEFAULT_CURTAIN_EXAGGERATION,
  resolveCurtainLayerAtDepth,
  updateGeologyCurtainElevations,
  type CurtainDepthOptions,
  type CurtainEdgeLayout,
  type CurtainEdgeName,
  type CurtainLayerLookup,
} from './geologyCurtainGeometry';

export const GEOLOGY_CURTAIN_PLUGIN_ID = 'geology-curtain' as const;

/** Live 4-edge geological stratigraphy & saturation cross-section curtain plugin. */
export class GeologyCurtain implements RendererLayerPlugin {
  readonly id = GEOLOGY_CURTAIN_PLUGIN_ID;
  readonly group = new THREE.Group();

  private metrics: TerrainGridMetrics | null = null;
  private layerCount = 0;
  private lastTerrainRevision = -1;
  private elevation = new Float32Array(0);
  private curtainBytes = new Uint8Array(0);
  private layerDepthsM = new Float32Array(0);
  private hasLayerDepths = false;
  private curtainExaggeration = DEFAULT_CURTAIN_EXAGGERATION;
  private baseY = 0;
  private detailStrength = 0.8;
  private lastLighting: TerrainLightingConfig | null = null;

  private curtainTex: THREE.DataTexture | null = null;
  private layerDepthTex: THREE.DataTexture | null = null;
  private material: THREE.ShaderMaterial | null = null;
  private curtainMesh: THREE.Mesh | null = null;

  constructor(curtainExaggeration = DEFAULT_CURTAIN_EXAGGERATION) {
    this.group.name = 'HydroSimGeologyCurtainGroup';
    this.curtainExaggeration = clampCurtainExaggeration(curtainExaggeration);
  }

  getMetrics(): TerrainGridMetrics | null { return this.metrics; }
  getLayerCount(): number { return this.layerCount; }
  getBaseY(): number { return this.baseY; }
  getCurtainExaggeration(): number { return this.curtainExaggeration; }
  getCurtainGeometry(): THREE.BufferGeometry | null { return this.curtainMesh?.geometry ?? null; }
  getCurtainTextureData(): Uint8Array { return this.curtainBytes; }
  getLayerDepthTextureData(): Float32Array { return this.layerDepthsM; }
  setVisible(visible: boolean): void { this.group.visible = visible; }

  setCurtainExaggeration(factor: number): void {
    const next = clampCurtainExaggeration(factor);
    if (next === this.curtainExaggeration) return;
    this.curtainExaggeration = next;
    if (this.material) {
      this.material.uniforms.uCurtainExaggeration!.value = this.curtainExaggeration;
    }
    this.syncGeometryVerts();
  }

  applyFrame(frame: RenderFrameTransfer): void {
    const expectedCols = 2 * (frame.nx + frame.ny);
    const cols = frame.edgeCurtainCols || expectedCols;
    const rows = Math.max(1, frame.edgeCurtainRows);
    const gridChanged =
      !this.metrics ||
      this.metrics.nx !== frame.nx ||
      this.metrics.ny !== frame.ny ||
      this.metrics.dx !== frame.dx ||
      this.layerCount !== rows ||
      this.curtainBytes.length !== cols * rows * 4;

    if (gridChanged) this.rebuild(frame.nx, frame.ny, frame.dx, cols, rows);

    const metrics = this.metrics!;
    const cellCount = metrics.nx * metrics.ny;
    const revChanged = gridChanged || frame.terrainRevision !== this.lastTerrainRevision;
    let geomDirty = false;

    if (frame.edgeLayerDepthM && frame.edgeLayerDepthM.length === cols * rows && revChanged) {
      this.layerDepthsM.set(frame.edgeLayerDepthM);
      this.hasLayerDepths = true;
      this.layerDepthTex!.needsUpdate = true;
      this.material!.uniforms.uHasLayerDepths!.value = 1.0;
      geomDirty = true;
    }

    if (frame.elevation && frame.elevation.length === cellCount && revChanged) {
      this.elevation.set(frame.elevation);
      geomDirty = true;
    }

    if (geomDirty) {
      this.syncGeometryVerts();
      this.lastTerrainRevision = frame.terrainRevision;
    }

    const copyLen = Math.min(this.curtainBytes.length, frame.edgeCurtainRgba.length);
    this.curtainBytes.set(frame.edgeCurtainRgba.subarray(0, copyLen));
    this.curtainTex!.needsUpdate = true;
  }

  setQualityPreset(preset: QualityPresetConfig): void {
    this.detailStrength = preset.detailNoiseStrength;
    if (this.material) this.material.uniforms.uDetailStrength!.value = this.detailStrength;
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

  private syncGeometryVerts(): void {
    if (!this.curtainMesh || !this.metrics) return;
    this.baseY = updateGeologyCurtainElevations(this.curtainMesh.geometry, this.metrics, this.elevation, {
      edgeLayerDepthM: this.hasLayerDepths ? this.layerDepthsM : null,
      layerCount: this.layerCount,
      curtainExaggeration: this.curtainExaggeration,
    });
  }

  private rebuild(nx: number, ny: number, dx: number, cols: number, rows: number): void {
    this.disposeGpuResources();
    this.metrics = createTerrainGridMetrics(nx, ny, dx, 1.0);
    this.layerCount = rows;
    this.lastTerrainRevision = -1;
    this.elevation = new Float32Array(nx * ny);
    this.curtainBytes = new Uint8Array(cols * rows * 4);
    this.layerDepthsM = new Float32Array(cols * rows);
    this.hasLayerDepths = false;

    this.curtainTex = new THREE.DataTexture(this.curtainBytes, cols, rows, THREE.RGBAFormat, THREE.UnsignedByteType);
    this.curtainTex.minFilter = THREE.NearestFilter;
    this.curtainTex.magFilter = THREE.NearestFilter;
    this.curtainTex.flipY = false;
    this.curtainTex.generateMipmaps = false;

    this.layerDepthTex = new THREE.DataTexture(this.layerDepthsM, cols, rows, THREE.RedFormat, THREE.FloatType);
    this.layerDepthTex.internalFormat = 'R32F';
    this.layerDepthTex.minFilter = THREE.NearestFilter;
    this.layerDepthTex.magFilter = THREE.NearestFilter;
    this.layerDepthTex.flipY = false;
    this.layerDepthTex.generateMipmaps = false;

    this.material = createGeologyCurtainMaterial({
      curtainTex: this.curtainTex,
      layerDepthTex: this.layerDepthTex,
      layerCount: rows,
      curtainExaggeration: this.curtainExaggeration,
      hasLayerDepths: false,
      detailStrength: this.detailStrength,
      maxSpanM: Math.max(this.metrics.widthM, this.metrics.depthM),
    });
    if (this.lastLighting) this.setLighting(this.lastLighting);

    const geometry = buildGeologyCurtainGeometry(this.metrics, this.elevation, {
      edgeLayerDepthM: null,
      layerCount: rows,
      curtainExaggeration: this.curtainExaggeration,
    });
    this.curtainMesh = new THREE.Mesh(geometry, this.material);
    this.curtainMesh.name = 'GeologyCurtainWalls';
    this.baseY = updateGeologyCurtainElevations(geometry, this.metrics, this.elevation, {
      edgeLayerDepthM: null,
      layerCount: rows,
      curtainExaggeration: this.curtainExaggeration,
    });
    this.group.add(this.curtainMesh);
  }

  private disposeGpuResources(): void {
    if (this.curtainMesh) {
      this.group.remove(this.curtainMesh);
      this.curtainMesh.geometry.dispose();
      this.curtainMesh = null;
    }
    this.material?.dispose();
    this.material = null;
    this.curtainTex?.dispose();
    this.curtainTex = null;
    this.layerDepthTex?.dispose();
    this.layerDepthTex = null;
  }

  dispose(): void {
    this.disposeGpuResources();
    this.metrics = null;
    this.layerCount = 0;
    this.lastTerrainRevision = -1;
    this.hasLayerDepths = false;
  }
}
