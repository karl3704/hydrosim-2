import * as THREE from 'three';
import { type MapLayerMode } from './mapLayers';
import {
  type QualityPresetConfig,
  type QualityPresetId,
  type RendererLayerPlugin,
  type RenderFrameTransfer,
} from './rendererContracts';
import {
  computeRainVisualIntensity,
  computeSnowlineElevationM,
  createPrecipitationShaderMaterial,
} from './shaders/precipitationShader.glsl';

export const PRECIPITATION_LAYER_PLUGIN_ID = 'precipitation-layer' as const;

export interface PrecipitationLayerStats {
  readonly activeStreaks: number;
  readonly maxStreaks: number;
  readonly rainMmPerHr: number;
  readonly visualIntensity: number;
  readonly snowlineElevationM: number;
  readonly visible: boolean;
  readonly animTimeSec: number;
}

const STREAK_BUDGET_BY_QUALITY: Readonly<Record<QualityPresetId, number>> = {
  pi5: 1800,
  balanced: 3200,
  high: 5000,
};

/** Deterministic LCG PRNG so raindrop distribution is 100% reproducible across runs & tests. */
function makeSeededRand(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function buildPrecipitationGeometry(
  maxStreaks: number,
  widthM: number,
  depthM: number,
): THREE.BufferGeometry {
  const vertCount = maxStreaks * 2;
  const positions = new Float32Array(vertCount * 3);
  const origins = new Float32Array(vertCount * 3);
  const endFlags = new Float32Array(vertCount);
  const seeds = new Float32Array(vertCount);
  const speeds = new Float32Array(vertCount);

  const rand = makeSeededRand(0x517cc1b7);
  const padW = widthM * 1.06;
  const padD = depthM * 1.06;
  const halfW = padW * 0.5;
  const halfD = padD * 0.5;

  for (let i = 0; i < maxStreaks; i++) {
    const x = rand() * padW - halfW;
    const z = rand() * padD - halfD;
    const yPhase = rand();
    const seed = rand();
    const speed = 0.52 + rand() * 0.34; // Cycles through boxHeight per second (~1.3-1.9 s fall time)

    for (let k = 0; k < 2; k++) {
      const v = i * 2 + k;
      const v3 = v * 3;
      positions[v3] = x;
      positions[v3 + 1] = 0;
      positions[v3 + 2] = z;
      origins[v3] = x;
      origins[v3 + 1] = yPhase;
      origins[v3 + 2] = z;
      endFlags[v] = k; // 0 = upper tail, 1 = lower tip
      seeds[v] = seed;
      speeds[v] = speed;
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('aOrigin', new THREE.BufferAttribute(origins, 3));
  geometry.setAttribute('aEndFlag', new THREE.BufferAttribute(endFlags, 1));
  geometry.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));
  geometry.setAttribute('aSpeed', new THREE.BufferAttribute(speeds, 1));
  geometry.setDrawRange(0, 0);
  return geometry;
}

/**
 * Single-draw-call GPU-animated 3D rain & alpine snowfall streak layer.
 * Zero per-frame CPU buffer updates; automatically splits rain vs. drifting snow at the freezing level.
 */
export class PrecipitationLayer implements RendererLayerPlugin {
  readonly id = PRECIPITATION_LAYER_PLUGIN_ID;
  readonly group = new THREE.Group();

  private geometry: THREE.BufferGeometry | null = null;
  private material: THREE.ShaderMaterial | null = null;
  private lines: THREE.LineSegments | null = null;

  private widthM = 0; private depthM = 0; private minZ = 0; private maxZ = 20;
  private maxStreaks = STREAK_BUDGET_BY_QUALITY.pi5; private activeStreaks = 0;
  private rainMmPerHr = 0; private visualIntensity = 0; private airTempC = 18;
  private snowRefElevationM = 0; private snowlineElevationM = Number.POSITIVE_INFINITY;
  private simRunning = false; private animTimeSec = 0; private lastTerrainRevision = -1; private opacityScale = 1; private disposed = false;

  constructor() {
    this.group.name = 'HydroSimPrecipitationGroup';
    this.group.visible = false;
  }

  setSimulationRunning(running: boolean): void { this.simRunning = running; }
  setMapLayerMode(mode: MapLayerMode): void {
    this.opacityScale = mode === 'waterways' ? 0.25 : 1.0;
    if (this.material) this.material.uniforms.uOpacityScale!.value = this.opacityScale;
  }
  getVisualIntensity(): number { return this.visualIntensity; }

  getStats(): PrecipitationLayerStats {
    return {
      activeStreaks: this.activeStreaks, maxStreaks: this.maxStreaks,
      rainMmPerHr: this.rainMmPerHr, visualIntensity: this.visualIntensity,
      snowlineElevationM: this.snowlineElevationM, visible: this.group.visible, animTimeSec: this.animTimeSec,
    };
  }

  applyFrame(frame: RenderFrameTransfer): void {
    if (this.disposed) return;
    const widthM = frame.nx * frame.dx;
    const depthM = frame.ny * frame.dx;
    const domainChanged = Math.abs(widthM - this.widthM) > 1e-3 || Math.abs(depthM - this.depthM) > 1e-3;

    if (frame.elevation && frame.elevation.length > 0 && (domainChanged || frame.terrainRevision !== this.lastTerrainRevision)) {
      let lo = Number.POSITIVE_INFINITY;
      let hi = Number.NEGATIVE_INFINITY;
      for (let i = 0; i < frame.elevation.length; i++) {
        const z = frame.elevation[i]!;
        if (z < lo) lo = z;
        if (z > hi) hi = z;
      }
      if (Number.isFinite(lo) && Number.isFinite(hi)) {
        this.minZ = lo;
        this.maxZ = hi;
      }
      this.lastTerrainRevision = frame.terrainRevision;
    }

    if (domainChanged || !this.lines) {
      this.widthM = widthM;
      this.depthM = depthM;
      this.rebuildMesh();
    }

    this.rainMmPerHr = Math.max(0, Number.isFinite(frame.rainMmPerHr) ? frame.rainMmPerHr! : 0);
    if (frame.airTempC !== undefined && Number.isFinite(frame.airTempC)) this.airTempC = frame.airTempC;
    if (frame.snowRefElevationM !== undefined && Number.isFinite(frame.snowRefElevationM)) {
      this.snowRefElevationM = frame.snowRefElevationM;
    }
    this.visualIntensity = computeRainVisualIntensity(this.rainMmPerHr);
    this.snowlineElevationM = computeSnowlineElevationM(this.airTempC, this.snowRefElevationM);
    this.syncUniformsAndDrawRange();
  }

  setQualityPreset(preset: QualityPresetConfig): void {
    if (this.disposed) return;
    const nextMax = STREAK_BUDGET_BY_QUALITY[preset.id];
    const budgetChanged = nextMax !== this.maxStreaks;
    this.maxStreaks = nextMax;
    if (budgetChanged && this.widthM > 0 && this.depthM > 0) {
      this.rebuildMesh();
    } else {
      this.syncUniformsAndDrawRange();
    }
  }

  update(): void {
    if (this.disposed || !this.group.visible || !this.material) return;
    if (this.simRunning) {
      this.animTimeSec += 1 / 60;
      this.material.uniforms.uTime!.value = this.animTimeSec;
    }
  }

  private rebuildMesh(): void {
    this.disposeMesh();
    if (this.widthM <= 0 || this.depthM <= 0) return;
    this.geometry = buildPrecipitationGeometry(this.maxStreaks, this.widthM, this.depthM);
    this.material = createPrecipitationShaderMaterial();
    this.lines = new THREE.LineSegments(this.geometry, this.material);
    this.lines.name = 'HydroSimPrecipitationStreaks';
    this.lines.frustumCulled = false;
    this.lines.renderOrder = 3;
    this.group.add(this.lines);
    this.syncUniformsAndDrawRange();
  }

  private syncUniformsAndDrawRange(): void {
    if (!this.material || !this.geometry) {
      this.group.visible = false;
      this.activeStreaks = 0;
      return;
    }
    if (this.visualIntensity <= 0) {
      this.group.visible = false;
      this.activeStreaks = 0;
      this.geometry.setDrawRange(0, 0);
      return;
    }

    const maxSpan = Math.max(this.widthM, this.depthM);
    const relief = Math.max(10, this.maxZ - this.minZ);
    const boxHeight = Math.max(160, maxSpan * 0.36, relief * 1.45);
    const streakLen = Math.max(8, Math.min(28, maxSpan * 0.032));
    const frac = 0.22 + 0.78 * this.visualIntensity;
    this.activeStreaks = Math.max(1, Math.min(this.maxStreaks, Math.round(this.maxStreaks * frac)));

    const u = this.material.uniforms;
    u.uTime!.value = this.animTimeSec;
    u.uIntensity!.value = this.visualIntensity;
    u.uOpacityScale!.value = this.opacityScale;
    u.uBoxBaseY!.value = this.minZ - 4;
    u.uBoxHeight!.value = boxHeight;
    u.uStreakLength!.value = streakLen;
    u.uSnowlineY!.value = Number.isFinite(this.snowlineElevationM) ? this.snowlineElevationM : 1e6;

    this.geometry.setDrawRange(0, this.activeStreaks * 2);
    this.group.visible = true;
  }

  private disposeMesh(): void {
    if (this.lines) { this.group.remove(this.lines); this.lines = null; }
    this.geometry?.dispose(); this.geometry = null;
    this.material?.dispose(); this.material = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.disposeMesh();
    this.activeStreaks = 0;
    this.visualIntensity = 0;
    this.group.visible = false;
  }
}
