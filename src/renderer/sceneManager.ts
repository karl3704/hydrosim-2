import * as THREE from 'three';
import { type ColumnRect } from '../core/inspect/columnTypes';
import { CameraRig } from './cameraRig';
import { FlowFieldTextures } from './flowFieldTextures';
import { GeologyCurtain } from './geologyCurtain';
import { InstancedLayers } from './instancedLayers';
import { type MapLayerMode } from './mapLayers';
import { PrecipitationLayer } from './precipitationLayer';
import {
  getQualityPreset, type QualityPresetConfig, type QualityPresetId,
  type RendererBridge, type RendererLayerPlugin, type RenderFrameTransfer, type SurfaceProbeSample,
} from './rendererContracts';
import { SceneLayerRegistry } from './sceneLayerRegistry';
import { TerrainMesh, type TerrainLodSummary } from './terrainMesh';
import { cellToWorldXZ, sampleElevationBilinear } from './terrainMath';
import { WaterSurface } from './waterSurface';
import {
  applyQualitySettingsToRenderer, createWebGl2Renderer, isDetachedRenderFrame,
  SCENE_GROUND_HEX, SCENE_SKY_HEX, SCENE_SUN_DIR, SCENE_SUN_HEX,
} from './webglContext';

export interface SceneManagerOptions {
  readonly initialQuality?: QualityPresetId;
  readonly autoStartLoop?: boolean;
}

/**
 * Three.js WebGL2 SceneManager implementing RendererBridge:
 * - WebGL2 context lifecycle, Orbit/Pan CameraRig, chunked TerrainMesh & plugin registry
 * - Double-Buffered RenderFrameTransfer ping-pong ownership return
 * - Analytical heightfield raycast picking & zero-Worker-message sampleSurface(x, y)
 */
export class SceneManager implements RendererBridge {
  readonly scene = new THREE.Scene();
  readonly cameraRig = new CameraRig();
  readonly flowField = new FlowFieldTextures();
  readonly terrainMesh = new TerrainMesh(this.flowField);
  readonly geologyCurtain = new GeologyCurtain();
  readonly waterSurface = new WaterSurface(this.flowField);
  readonly instancedLayers = new InstancedLayers();
  readonly precipitationLayer = new PrecipitationLayer();

  private readonly sunLight: THREE.DirectionalLight;
  private readonly hemiLight: THREE.HemisphereLight;
  private readonly layers: SceneLayerRegistry;
  private readonly rayOrigin = new THREE.Vector3();
  private readonly rayDir = new THREE.Vector3();
  private readonly autoStartLoop: boolean;

  private quality: QualityPresetConfig;
  private renderer: THREE.WebGLRenderer | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private heldFrame: RenderFrameTransfer | null = null;
  private hasFramedGrid = false;
  private lastGridKey = '';
  private lastBoundsMidZ = 0;
  private lastBoundsReliefZ = 0;
  private rafId: number | null = null;
  private contextLost = false;
  private disposed = false;
  private lastLodSummary: TerrainLodSummary = { chunkCount: 0, lodCounts: [0, 0, 0] };

  private readonly onContextLostBound = (ev: Event): void => {
    ev.preventDefault(); this.contextLost = true; this.stopRenderLoop();
  };
  private readonly onContextRestoredBound = (): void => {
    this.contextLost = false; if (this.autoStartLoop && !this.disposed) this.startRenderLoop();
  };

  constructor(options: SceneManagerOptions = {}) {
    this.quality = getQualityPreset(options.initialQuality ?? 'pi5');
    this.autoStartLoop = options.autoStartLoop ?? true;

    this.scene.background = new THREE.Color(SCENE_SKY_HEX);
    this.scene.fog = new THREE.Fog(SCENE_SKY_HEX, 600, 2200);
    this.hemiLight = new THREE.HemisphereLight(SCENE_SKY_HEX, SCENE_GROUND_HEX, 0.72);
    this.sunLight = new THREE.DirectionalLight(SCENE_SUN_HEX, 1.35);
    this.sunLight.position.copy(SCENE_SUN_DIR).multiplyScalar(600);
    this.scene.add(
      this.hemiLight, this.sunLight, this.terrainMesh.group,
      this.geologyCurtain.group, this.waterSurface.group,
      this.instancedLayers.group, this.precipitationLayer.group,
    );
    this.terrainMesh.setQualityPreset(this.quality);
    this.instancedLayers.setOnBarriersChanged((barriers) => this.flowField.setBarriers(barriers));
    this.layers = new SceneLayerRegistry({
      scene: this.scene, sunLight: this.sunLight, flowField: this.flowField,
      terrainMesh: this.terrainMesh, geologyCurtain: this.geologyCurtain,
      waterSurface: this.waterSurface, instancedLayers: this.instancedLayers,
      precipitationLayer: this.precipitationLayer,
    }, this.quality);
  }

  mount(canvas: HTMLCanvasElement): void {
    if (this.disposed) throw new Error('Cannot mount a disposed SceneManager.');
    this.unmountRenderer();
    this.renderer = createWebGl2Renderer(canvas, this.quality);
    this.canvas = canvas;
    this.contextLost = false;
    canvas.addEventListener('webglcontextlost', this.onContextLostBound, false);
    canvas.addEventListener('webglcontextrestored', this.onContextRestoredBound, false);
    this.cameraRig.attach(canvas);
    applyQualitySettingsToRenderer(this.renderer, this.sunLight, this.quality);
    this.resize(canvas.clientWidth || canvas.width || 800, canvas.clientHeight || canvas.height || 600);
    if (this.autoStartLoop) this.startRenderLoop();
  }

  resize(width: number, height: number): void {
    if (width <= 0 || height <= 0) return;
    this.cameraRig.resize(width, height);
    this.renderer?.setSize(width, height, false);
  }

  applyFrame(frame: RenderFrameTransfer): RenderFrameTransfer | null {
    if (this.disposed) throw new Error('Cannot applyFrame to a disposed SceneManager.');
    if (isDetachedRenderFrame(frame)) throw new RangeError('Received detached ArrayBuffer in RenderFrameTransfer.');
    if (frame === this.heldFrame) throw new RangeError('Received duplicate RenderFrameTransfer currently held by SceneManager.');

    const gridKey = `${frame.nx}x${frame.ny}@${frame.dx}`;
    const isNewGrid = gridKey !== this.lastGridKey;
    this.layers.applyFrame(frame);

    const bounds = this.terrainMesh.getElevationBounds();
    const midZ = 0.5 * (bounds.minZ + bounds.maxZ);
    const reliefZ = Math.max(1, bounds.maxZ - bounds.minZ);
    const elevationShifted =
      frame.elevation !== undefined && this.hasFramedGrid &&
      Math.abs(midZ - this.lastBoundsMidZ) > Math.max(30, this.lastBoundsReliefZ * 0.6);

    const overcast = this.precipitationLayer.getVisualIntensity();
    if (isNewGrid || !this.hasFramedGrid || elevationShifted) {
      this.lastGridKey = gridKey; this.hasFramedGrid = true;
      this.lastBoundsMidZ = midZ; this.lastBoundsReliefZ = reliefZ;
      this.layers.syncLightingAndFog(overcast);
      this.focusTerrain();
    } else {
      if (frame.elevation !== undefined) { this.lastBoundsMidZ = midZ; this.lastBoundsReliefZ = reliefZ; }
      if (Math.abs(overcast - this.layers.getLastWeatherOvercast()) > 0.04) this.layers.syncLightingAndFog(overcast);
    }

    const previous = this.heldFrame;
    this.heldFrame = frame;
    return previous;
  }

  releaseHeldFrame(): RenderFrameTransfer | null {
    const prev = this.heldFrame; this.heldFrame = null; return prev;
  }

  setQualityPreset(presetId: QualityPresetId): void {
    this.quality = getQualityPreset(presetId);
    this.layers.setQualityPreset(this.quality);
    if (this.renderer) applyQualitySettingsToRenderer(this.renderer, this.sunLight, this.quality);
    this.lastLodSummary = this.terrainMesh.updateLod(this.cameraRig.camera.position, this.quality);
  }

  getQualityPreset(): QualityPresetConfig { return this.quality; }

  raycastCell(ndcX: number, ndcY: number): [number, number] | null {
    if (!Number.isFinite(ndcX) || !Number.isFinite(ndcY)) return null;
    this.cameraRig.buildRayFromNdc(ndcX, ndcY, this.rayOrigin, this.rayDir);
    return this.terrainMesh.raycastWorldRay(this.rayOrigin, this.rayDir);
  }

  sampleSurface(x: number, y: number): SurfaceProbeSample | null { return this.layers.sampleSurface(x, y); }
  hasShallowBedrock(): boolean { return this.layers.hasShallowBedrock(); }
  setSelectionRect(rect: ColumnRect | null): void { this.terrainMesh.setSelectionRect(rect); }
  setHoveredCell(cell: readonly [number, number] | null, brushRadiusCells = 0.5): void { this.terrainMesh.setHoveredCell(cell, brushRadiusCells); }
  setPrimaryOrbitEnabled(enabled: boolean): void { this.cameraRig.setPrimaryOrbitEnabled(enabled); }
  setOnUserCameraMove(cb: (() => void) | null): void { this.cameraRig.setOnUserCameraMove(cb); }
  setSimulationRunning(running: boolean): void { this.precipitationLayer.setSimulationRunning(running); }
  getMapLayerMode(): MapLayerMode { return this.layers.getMapLayerMode(); }
  setMapLayerMode(mode: MapLayerMode): void { this.layers.setMapLayerMode(mode); }
  getCurtainExaggeration(): number { return this.geologyCurtain.getCurtainExaggeration(); }
  setCurtainExaggeration(factor: number): void { this.geologyCurtain.setCurtainExaggeration(factor); }
  registerPlugin(plugin: RendererLayerPlugin): void { this.layers.register(plugin, this.quality); }
  unregisterPlugin(id: string): void { this.layers.unregister(id); }
  getLastLodSummary(): TerrainLodSummary { return this.lastLodSummary; }

  focusTerrain(): void {
    const metrics = this.terrainMesh.getMetrics();
    if (!metrics) return;
    const { minZ, maxZ } = this.terrainMesh.getElevationBounds();
    this.cameraRig.frameTerrain(metrics, minZ, maxZ);
    this.lastLodSummary = this.terrainMesh.updateLod(this.cameraRig.camera.position, this.quality);
  }

  focusCell(cellX: number, cellY: number, zoomDistanceM = 95): void {
    const metrics = this.terrainMesh.getMetrics();
    if (!metrics) return;
    const [wx, wz] = cellToWorldXZ(metrics, cellX, cellY);
    const elev = this.terrainMesh.getElevationData();
    const wy = elev.length >= metrics.nx * metrics.ny ? sampleElevationBilinear(elev, metrics, wx, wz) : 0;
    this.cameraRig.focusPoint(wx, wy, wz, zoomDistanceM);
    this.lastLodSummary = this.terrainMesh.updateLod(this.cameraRig.camera.position, this.quality);
  }

  renderNow(): void {
    if (this.disposed || this.contextLost) return;
    this.cameraRig.update();
    const camPos = this.cameraRig.camera.position;
    this.lastLodSummary = this.terrainMesh.updateLod(camPos, this.quality);
    this.layers.updateAll(camPos);
    this.renderer?.render(this.scene, this.cameraRig.camera);
  }

  private startRenderLoop(): void {
    if (this.rafId !== null || typeof requestAnimationFrame !== 'function') return;
    const tick = (): void => {
      this.rafId = null;
      if (this.disposed || this.contextLost) return;
      this.renderNow();
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private stopRenderLoop(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId); this.rafId = null;
    }
  }

  private unmountRenderer(): void {
    this.stopRenderLoop();
    if (this.canvas) {
      this.canvas.removeEventListener('webglcontextlost', this.onContextLostBound);
      this.canvas.removeEventListener('webglcontextrestored', this.onContextRestoredBound);
      this.canvas = null;
    }
    this.cameraRig.detach();
    this.renderer?.dispose();
    this.renderer = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unmountRenderer();
    this.layers.dispose();
    this.terrainMesh.dispose();
    this.flowField.dispose();
    this.cameraRig.dispose();
    this.heldFrame = null;
  }
}
