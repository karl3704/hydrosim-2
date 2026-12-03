import { computeSubstrateTurbidity } from './sedimentPalette';

/** Matches physics dry threshold h_eps = 1e-4 m (docs/physics.md section 2). */
export const WATER_DRY_THRESHOLD_M = 1e-4;
export const WATER_ALPHA_FEATHER_M = 0.0035;
export const WATER_FOAM_SPEED_MIN = 0.95;
export const WATER_FOAM_SPEED_MAX = 2.6;
export const WATER_FRESNEL_F0 = 0.02;
export const WATER_BARRIER_STEP_M = 0.03;

/** Flow-map sampling constants mirrored identically between GLSL and CPU tests (P1-2). */
export const WATER_FLOW_UV_SCALE = 0.032;
export const WATER_FLOW_ADVECT_TAU = 0.14;
export const WATER_FLOW_CYCLE_HZ = 0.34;
export const WATER_FLOW_ANISO_STEP = 0.036;

export interface WaterOpticalSample {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly alpha: number;
  readonly transmittance: readonly [number, number, number];
  readonly turbidity: number;
}

export interface WaterFlowPackSummary {
  readonly wetCellCount: number;
  readonly maxDepthM: number;
  readonly maxSpeedMs: number;
}

function clamp01(v: number): number { return v < 0 ? 0 : v > 1 ? 1 : v; }

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

/**
 * CPU mirror of the direction-stable two-phase flow-map UV formula in waterDetailChunk.glsl.ts:
 * `uv_i = worldXZ * s - dir * adv * flowActive * tau * (p_i - 0.5) + offset_i`
 * Avoids rotating `worldXZ` around the world origin so small direction changes yield <= 0.02 UV shift.
 */
export function computeWaterFlowMapUv(
  worldX: number,
  worldZ: number,
  velX: number,
  velY: number,
  timeSec: number,
  phaseIndex: 0 | 1 = 0,
): readonly [number, number] {
  const speed = Math.hypot(velX, velY);
  const flowActive = smoothstep(0.015, 0.10, speed);
  const dirX = flowActive > 0.001 ? velX / Math.max(speed, 1e-4) : 1;
  const dirY = flowActive > 0.001 ? velY / Math.max(speed, 1e-4) : 0;
  const adv = Math.max(0.04, Math.min(3.5, speed));
  const rawPhase = timeSec * WATER_FLOW_CYCLE_HZ + (phaseIndex === 1 ? 0.5 : 0);
  const phase = rawPhase - Math.floor(rawPhase);
  const disp = adv * flowActive * WATER_FLOW_ADVECT_TAU * (phase - 0.5);
  const offX = phaseIndex === 1 ? 0.37 : 0;
  const offZ = phaseIndex === 1 ? 0.29 : 0;
  return [
    worldX * WATER_FLOW_UV_SCALE - dirX * disp + offX,
    worldZ * WATER_FLOW_UV_SCALE - dirY * disp + offZ,
  ];
}

/** CPU mirror of the watertight vertex displacement (prevents dry-bank climbing and z-fighting). */
export function computeWaterVertexY(
  bedElevationM: number,
  depthM: number,
  wetNeighborMeanEtaY: number | null,
  verticalExaggeration = 1.0,
): number {
  const bedY = bedElevationM * verticalExaggeration;
  if (depthM > WATER_DRY_THRESHOLD_M) {
    const bias = 0.002 + 0.006 * smoothstep(WATER_DRY_THRESHOLD_M, 0.05, depthM);
    return (bedElevationM + depthM) * verticalExaggeration + bias;
  }
  if (wetNeighborMeanEtaY !== null && Number.isFinite(wetNeighborMeanEtaY)) {
    return Math.min(bedY - 0.008, wetNeighborMeanEtaY);
  }
  return bedY - 0.05;
}

/**
 * CPU mirror of Beer-Lambert depth absorption, substrate turbidity, and river vs. overflow optics.
 * Synchronized 1:1 with waterShader.glsl.ts (including sedimentPalette substrate lookup).
 */
export function computeBeerLambertColor(
  depthM: number,
  speedMs: number,
  channelMask = 0,
  substrateMaterialId = 4,
  landuseId = 2,
): WaterOpticalSample {
  if (depthM <= WATER_DRY_THRESHOLD_M) {
    return { r: 0, g: 0, b: 0, alpha: 0, transmittance: [1, 1, 1], turbidity: 0 };
  }
  const ch = clamp01(channelMask);
  const tR = Math.exp(-1.15 * depthM);
  const tG = Math.exp(-0.42 * depthM);
  const tB = Math.exp(-0.24 * depthM);

  const deepR = 0.09 + (0.04 - 0.09) * ch;
  const deepG = 0.25 + (0.19 - 0.25) * ch;
  const deepB = 0.35 + (0.38 - 0.35) * ch;
  const shalR = 0.23 + (0.16 - 0.23) * ch;
  const shalG = 0.56 + (0.50 - 0.56) * ch;
  const shalB = 0.60 + (0.66 - 0.60) * ch;

  const cleanR = deepR + (shalR - deepR) * tR;
  const cleanG = deepG + (shalG - deepG) * tG;
  const cleanB = deepB + (shalB - deepB) * tB;

  const sub = computeSubstrateTurbidity(substrateMaterialId, landuseId, speedMs, depthM);
  const shallowChAtten = 1 + (0.45 + 0.55 * smoothstep(0.01, 0.06, depthM) - 1) * ch;
  const turbidity = sub.turbidity * shallowChAtten;
  const tMix = turbidity * 0.78;
  const r = cleanR + (sub.r - cleanR) * tMix;
  const g = cleanG + (sub.g - cleanG) * tMix;
  const b = cleanB + (sub.b - cleanB) * tMix;

  const isUrbanSheet = (1 - ch) * (Math.round(landuseId) === 1 ? 1 : 0);
  const featherDepth = WATER_ALPHA_FEATHER_M + (0.010 - WATER_ALPHA_FEATHER_M) * isUrbanSheet;
  const beerAlpha = 1 - Math.exp(-3.4 * depthM);
  const feather = smoothstep(WATER_DRY_THRESHOLD_M, featherDepth, depthM);
  const baseMinAlpha = (0.34 + 0.14 * ch) * (1 - 0.65 * isUrbanSheet);
  const alpha = clamp01((baseMinAlpha + (0.95 - baseMinAlpha) * beerAlpha) * feather + turbidity * 0.14 * feather);
  return { r, g, b, alpha, transmittance: [tR, tG, tB], turbidity };
}

/**
 * CPU mirror of GPU whitewater, front-only contact foam, and barrier-step foam intensity [0..1].
 * Matches waterShader.glsl.ts 1:1; defaults `foamMask = 0` to evaluate the GPU worst-case floor.
 */
export function computeWaterFoamFactor(
  depthM: number,
  speedMs: number,
  frontFactor = 0,
  barrierStepFactor = 0,
  foamMask = 0,
): number {
  if (depthM <= WATER_DRY_THRESHOLD_M) return 0;
  const speed = Math.max(0, speedMs);
  const mask = clamp01(foamMask);
  const froude = speed / Math.sqrt(9.81 * Math.max(depthM, 0.004));
  const superCrit =
    smoothstep(1.0, 1.85, froude) *
    smoothstep(0.015, 0.08, depthM) *
    smoothstep(0.45, 1.1, speed);
  const rapidFoam =
    smoothstep(WATER_FOAM_SPEED_MIN, WATER_FOAM_SPEED_MAX, speed) *
    smoothstep(0.02, 0.10, depthM) *
    0.55;
  const frontFoam = clamp01(frontFactor) * smoothstep(0.05, 0.25, speed) * 0.68;
  const barrierFoam = clamp01(barrierStepFactor) * 0.78;
  return Math.min(
    0.92,
    Math.max(superCrit * 0.78, rapidFoam) * (0.28 + 0.72 * mask) +
      (frontFoam + barrierFoam) * (0.60 + 0.40 * mask),
  );
}

/** CPU mirror of Schlick Fresnel reflectance gated by QualityPresetConfig.waterReflections. */
export function computeFresnelReflectance(nDotV: number, reflectionsEnabled: boolean): number {
  if (!reflectionsEnabled) return 0;
  const c = clamp01(nDotV);
  return WATER_FRESNEL_F0 + (1 - WATER_FRESNEL_F0) * Math.pow(1 - c, 5);
}

/** Zero-allocation hot-path RGBA32F flow packer: [h, velX, velY, |v|] per cell. */
export function packFlowTextureData(
  waterDepth: Float32Array,
  velX: Float32Array,
  velY: Float32Array,
  outFlowRgba: Float32Array,
  dryThreshold: number = WATER_DRY_THRESHOLD_M,
): WaterFlowPackSummary {
  const n = Math.min(waterDepth.length, velX.length, velY.length, Math.floor(outFlowRgba.length / 4));
  let wetCellCount = 0;
  let maxDepthM = 0;
  let maxSpeedMs = 0;

  for (let i = 0; i < n; i++) {
    const rawH = waterDepth[i]!;
    const h = rawH > 0 && Number.isFinite(rawH) ? rawH : 0;
    const off = i * 4;
    if (h >= dryThreshold) {
      const vx = Number.isFinite(velX[i]!) ? velX[i]! : 0;
      const vy = Number.isFinite(velY[i]!) ? velY[i]! : 0;
      const speed = Math.hypot(vx, vy);
      outFlowRgba[off] = h;
      outFlowRgba[off + 1] = vx;
      outFlowRgba[off + 2] = vy;
      outFlowRgba[off + 3] = speed;
      wetCellCount++;
      if (h > maxDepthM) maxDepthM = h;
      if (speed > maxSpeedMs) maxSpeedMs = speed;
    } else {
      outFlowRgba[off] = 0;
      outFlowRgba[off + 1] = 0;
      outFlowRgba[off + 2] = 0;
      outFlowRgba[off + 3] = 0;
    }
  }
  return { wetCellCount, maxDepthM, maxSpeedMs };
}
