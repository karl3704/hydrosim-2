import * as THREE from 'three';
import {
  buildBedrockCapGeometry,
  buildGeologyCurtainGeometry,
  computeCurtainBaseY,
  updateGeologyCurtainElevations,
} from './geologyCurtainGeometry';
import { type QualityPresetConfig, type RendererLayerPlugin, type RenderFrameTransfer } from './rendererContracts';
import { createGeologyCurtainMaterial } from './shaders/geologyCurtainShader.glsl';
import { createTerrainGridMetrics, type TerrainGridMetrics } from './terrainMath';
import { type TerrainLightingConfig } from './terrainMesh';

export {
  buildGeologyCurtainGeometry,
  computeCurtainBaseY,
  computeCurtainEdgeLayouts,
  computeCurtainSkirtDepthM,
  updateGeologyCurtainElevations,
  type CurtainEdgeLayout,
  type CurtainEdgeName,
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
  private baseY = 0;
  private detailStrength = 0.8;
  private lastLighting: TerrainLightingConfig | null = null;

  private curtainTex: THREE.DataTexture | null = null;
  private material: THREE.ShaderMaterial | null = null;
  private curtainMesh: THREE.Mesh | null = null;
  private capMesh: THREE.Mesh | null = null;
  private capMaterial: THREE.MeshBasicMaterial | null = null;

  constructor() { this.group.name = 'HydroSimGeologyCurtainGroup'; }

  getMetrics(): TerrainGridMetrics | null { return this.metrics; }
  getLayerCount(): number { return this.layerCount; }
  getBaseY(): number { return this.baseY; }
  getCurtainGeometry(): THREE.BufferGeometry | null { return this.curtainMesh?.geometry ?? null; }
  getCurtainTextureData(): Uint8Array { return this.curtainBytes; }
  setVisible(visible: boolean): void { this.group.visible = visible; }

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
    if (frame.elevation && frame.elevation.length === cellCount) {
      if (gridChanged || frame.terrainRevision !== this.lastTerrainRevision) {
        this.elevation.set(frame.elevation);
        let minZ = Infinity;
        for (let i = 0; i < cellCount; i++) {
          const z = this.elevation[i]!;
          if (z < minZ) minZ = z;
        }
        this.baseY = computeCurtainBaseY(Number.isFinite(minZ) ? minZ : 0, metrics);
        updateGeologyCurtainElevations(this.curtainMesh!.geometry, metrics, this.elevation, this.baseY);
        this.syncCapY(this.baseY);
        this.lastTerrainRevision = frame.terrainRevision;
      }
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

  private rebuild(nx: number, ny: number, dx: number, cols: number, rows: number): void {
    this.disposeGpuResources();
    this.metrics = createTerrainGridMetrics(nx, ny, dx, 1.0);
    this.layerCount = rows;
    this.lastTerrainRevision = -1;
    this.elevation = new Float32Array(nx * ny);
    this.curtainBytes = new Uint8Array(cols * rows * 4);
    this.baseY = computeCurtainBaseY(0, this.metrics);

    this.curtainTex = new THREE.DataTexture(this.curtainBytes, cols, rows, THREE.RGBAFormat, THREE.UnsignedByteType);
    this.curtainTex.minFilter = THREE.NearestFilter;
    this.curtainTex.magFilter = THREE.NearestFilter;
    this.curtainTex.flipY = false;
    this.curtainTex.generateMipmaps = false;

    this.material = createGeologyCurtainMaterial({
      curtainTex: this.curtainTex,
      layerCount: rows,
      detailStrength: this.detailStrength,
      maxSpanM: Math.max(this.metrics.widthM, this.metrics.depthM),
    });
    if (this.lastLighting) this.setLighting(this.lastLighting);

    const geometry = buildGeologyCurtainGeometry(this.metrics, this.elevation, this.baseY);
    this.curtainMesh = new THREE.Mesh(geometry, this.material);
    this.curtainMesh.name = 'GeologyCurtainWalls';
    this.capMaterial = new THREE.MeshBasicMaterial({ color: 0x221f1c });
    this.capMesh = new THREE.Mesh(buildBedrockCapGeometry(this.metrics, this.baseY), this.capMaterial);
    this.capMesh.name = 'GeologyCurtainBedrockCap';
    this.group.add(this.curtainMesh, this.capMesh);
  }

  private syncCapY(baseY: number): void {
    if (!this.capMesh) return;
    const attr = this.capMesh.geometry.getAttribute('position') as THREE.BufferAttribute;
    const arr = attr.array as Float32Array;
    arr[1] = baseY; arr[4] = baseY; arr[7] = baseY; arr[10] = baseY;
    attr.needsUpdate = true;
    this.capMesh.geometry.computeBoundingBox();
    this.capMesh.geometry.computeBoundingSphere();
  }

  private disposeGpuResources(): void {
    if (this.curtainMesh) { this.group.remove(this.curtainMesh); this.curtainMesh.geometry.dispose(); this.curtainMesh = null; }
    if (this.capMesh) { this.group.remove(this.capMesh); this.capMesh.geometry.dispose(); this.capMesh = null; }
    this.capMaterial?.dispose(); this.capMaterial = null;
    this.material?.dispose(); this.material = null;
    this.curtainTex?.dispose(); this.curtainTex = null;
  }

  dispose(): void { this.disposeGpuResources(); this.metrics = null; this.layerCount = 0; this.lastTerrainRevision = -1; }
}
