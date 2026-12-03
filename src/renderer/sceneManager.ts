import * as THREE from 'three';
import { CameraRig } from './cameraRig';
import { FlowFieldTextures } from './flowFieldTextures';
import { GeologyCurtain } from './geologyCurtain';
import { InstancedLayers } from './instancedLayers';
import { type MapLayerMode } from './mapLayers';
import { PrecipitationLayer } from './precipitationLayer';
import {
  getQualityPreset, type QualityPresetConfig, type QualityPresetId,
  type RendererBridge, type RendererLayerPlugin, type RenderFrameTransfer,
} from './rendererContracts';
import { TerrainMesh, type TerrainLodSummary } from './terrainMesh';
import { cellToWorldXZ, sampleElevationBilinear } from './terrainMath';
import { WaterSurface } from './waterSurface';
import {
  applyQualitySettingsToRenderer, createWebGl2Renderer, isDetachedRenderFrame,
  SCENE_GROUND_HEX, SCENE_SKY_AMBIENT_HEX, SCENE_SKY_HEX, SCENE_SUN_DIR, SCENE_SUN_HEX,
} from './webglContext';

export interface SceneManagerOptions {
  readonly initialQuality?: QualityPresetId;
  readonly autoStartLoop?: boolean;
}

/**
 * Three.js WebGL2 SceneManager implementing RendererBridge:
 * - WebGL2 context lifecycle & Pi-5 / Balanced / High quality tiers
 * - Orbit/Pan CameraRig + chunked TerrainMesh (frustum culling, LOD, moisture darkening)
 * - Double-Buffered RenderFrameTransfer ping-pong ownership return
 * - Analytical heightfield raycast cell picking (works identically in browser and Node tests)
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
  private readonly rayOrigin = new THREE.Vector3();
  private readonly rayDir = new THREE.Vector3();
  private readonly plugins = new Map<string, RendererLayerPlugin>();
  private readonly autoStartLoop: boolean;

  private quality: QualityPresetConfig;
  private mapLayerMode: MapLayerMode = 'realistic';
  private renderer: THREE.WebGLRenderer | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private heldFrame: RenderFrameTransfer | null = null;
  private hasFramedGrid = false;
  private lastGridKey = '';
  private lastBoundsMidZ = 0;
  private lastBoundsReliefZ = 0;
  private lastWeatherOvercast = -1;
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
    this.registerPlugin(this.geologyCurtain);
    this.registerPlugin(this.waterSurface);
    this.registerPlugin(this.instancedLayers);
    this.registerPlugin(this.precipitationLayer);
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
    if (isDetachedRenderFrame(frame)) {
      throw new RangeError('Received detached ArrayBuffer in RenderFrameTransfer.');
    }
    if (frame === this.heldFrame) {
      throw new RangeError('Received duplicate RenderFrameTransfer currently held by SceneManager.');
    }

    const gridKey = `${frame.nx}x${frame.ny}@${frame.dx}`;
    const isNewGrid = gridKey !== this.lastGridKey;

    this.flowField.updateFromFrame(frame);
    this.terrainMesh.updateFromFrame(frame);
    for (const plugin of this.plugins.values()) plugin.applyFrame(frame);

    const bounds = this.terrainMesh.getElevationBounds();
    const midZ = 0.5 * (bounds.minZ + bounds.maxZ);
    const reliefZ = Math.max(1, bounds.maxZ - bounds.minZ);
    const elevationShifted =
      frame.elevation !== undefined &&
      this.hasFramedGrid &&
      Math.abs(midZ - this.lastBoundsMidZ) > Math.max(30, this.lastBoundsReliefZ * 0.6);

    const overcast = this.precipitationLayer.getVisualIntensity();
    if (isNewGrid || !this.hasFramedGrid || elevationShifted) {
      this.lastGridKey = gridKey;
      this.hasFramedGrid = true;
      this.lastBoundsMidZ = midZ;
      this.lastBoundsReliefZ = reliefZ;
      this.syncLightingAndFog(overcast);
      this.focusTerrain();
    } else {
      if (frame.elevation !== undefined) {
        this.lastBoundsMidZ = midZ;
        this.lastBoundsReliefZ = reliefZ;
      }
      if (Math.abs(overcast - this.lastWeatherOvercast) > 0.04) {
        this.syncLightingAndFog(overcast);
      }
    }

    const previous = this.heldFrame;
    this.heldFrame = frame;
    return previous;
  }

  releaseHeldFrame(): RenderFrameTransfer | null {
    const prev = this.heldFrame;
    this.heldFrame = null;
    return prev;
  }

  setQualityPreset(presetId: QualityPresetId): void {
    this.quality = getQualityPreset(presetId);
    this.terrainMesh.setQualityPreset(this.quality);
    for (const plugin of this.plugins.values()) plugin.setQualityPreset?.(this.quality);
    if (this.renderer) applyQualitySettingsToRenderer(this.renderer, this.sunLight, this.quality);
    this.lastLodSummary = this.terrainMesh.updateLod(this.cameraRig.camera.position, this.quality);
  }

  getQualityPreset(): QualityPresetConfig { return this.quality; }
  raycastCell(ndcX: number, ndcY: number): [number, number] | null {
    if (!Number.isFinite(ndcX) || !Number.isFinite(ndcY)) return null;
    this.cameraRig.buildRayFromNdc(ndcX, ndcY, this.rayOrigin, this.rayDir);
    return this.terrainMesh.raycastWorldRay(this.rayOrigin, this.rayDir);
  }

  setHoveredCell(cell: readonly [number, number] | null, brushRadiusCells = 0.5): void { this.terrainMesh.setHoveredCell(cell, brushRadiusCells); }
  setPrimaryOrbitEnabled(enabled: boolean): void { this.cameraRig.setPrimaryOrbitEnabled(enabled); }
  setOnUserCameraMove(cb: (() => void) | null): void { this.cameraRig.setOnUserCameraMove(cb); }
  setSimulationRunning(running: boolean): void { this.precipitationLayer.setSimulationRunning(running); }
  getMapLayerMode(): MapLayerMode { return this.mapLayerMode; }
  setMapLayerMode(mode: MapLayerMode): void {
    this.mapLayerMode = mode;
    this.terrainMesh.setMapLayerMode(mode);
    this.waterSurface.setMapLayerMode(mode);
    this.instancedLayers.setMapLayerMode(mode);
    this.precipitationLayer.setMapLayerMode(mode);
  }
  getCurtainExaggeration(): number { return this.geologyCurtain.getCurtainExaggeration(); }
  setCurtainExaggeration(factor: number): void { this.geologyCurtain.setCurtainExaggeration(factor); }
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

  registerPlugin(plugin: RendererLayerPlugin): void {
    const existing = this.plugins.get(plugin.id);
    if (existing && existing !== plugin) existing.dispose();
    this.plugins.set(plugin.id, plugin);
    plugin.setQualityPreset?.(this.quality);
  }

  unregisterPlugin(id: string): void {
    const existing = this.plugins.get(id);
    if (!existing) return;
    existing.dispose();
    this.plugins.delete(id);
  }

  getLastLodSummary(): TerrainLodSummary { return this.lastLodSummary; }

  renderNow(): void {
    if (this.disposed || this.contextLost) return;
    this.cameraRig.update();
    const camPos = this.cameraRig.camera.position;
    this.lastLodSummary = this.terrainMesh.updateLod(camPos, this.quality);
    for (const plugin of this.plugins.values()) {
      plugin.update?.([camPos.x, camPos.y, camPos.z]);
    }
    this.terrainMesh.setAnimTime(this.waterSurface.getAnimTimeSec());
    this.renderer?.render(this.scene, this.cameraRig.camera);
  }

  private syncLightingAndFog(overcast = 0): void {
    const metrics = this.terrainMesh.getMetrics();
    if (!metrics) return;
    const t = Math.max(0, Math.min(1, overcast));
    this.lastWeatherOvercast = t;
    const maxSpan = Math.max(metrics.widthM, metrics.depthM);
    const fogNear = maxSpan * 1.15;
    const fogFar = maxSpan * 4.0;
    const skyCol = new THREE.Color(SCENE_SKY_HEX).lerp(new THREE.Color(0x98aec2), t * 0.48);
    const skyAmb = new THREE.Color(SCENE_SKY_AMBIENT_HEX).lerp(new THREE.Color(0x8ea2b5), t * 0.42);
    const sunCol = new THREE.Color(SCENE_SUN_HEX).lerp(new THREE.Color(0xdbe4ed), t * 0.36);
    this.scene.background = skyCol.clone();
    this.scene.fog = new THREE.Fog(skyCol.getHex(), fogNear, fogFar);
    this.sunLight.intensity = 1.35 - 0.34 * t;
    const lighting = {
      sunDirection: SCENE_SUN_DIR, sunColor: sunCol,
      skyColor: skyAmb, groundColor: new THREE.Color(SCENE_GROUND_HEX),
      fogColor: skyCol, fogNear, fogFar,
    };
    this.terrainMesh.setLighting(lighting);
    this.geologyCurtain.setLighting(lighting);
    this.waterSurface.setLighting(lighting);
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
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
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
    for (const plugin of this.plugins.values()) plugin.dispose();
    this.plugins.clear();
    this.terrainMesh.dispose();
    this.flowField.dispose();
    this.cameraRig.dispose();
    this.heldFrame = null;
  }
}
