/** Matches physics dry threshold h_eps = 1e-4 m (docs/physics.md section 2). */
export const WATER_DRY_THRESHOLD_M = 1e-4;
export const WATER_ALPHA_FEATHER_M = 0.0035;
export const WATER_FOAM_SPEED_MIN = 0.45;
export const WATER_FOAM_SPEED_MAX = 2.6;
export const WATER_FRESNEL_F0 = 0.02;
export const WATER_BARRIER_STEP_M = 0.03;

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
 * CPU mirror of Beer-Lambert depth absorption, velocity turbidity, and river vs. overflow optics.
 * channelMask in [0, 1] separates permanent river channels (deep blue, crisp rim) from shallow overflow.
 */
export function computeBeerLambertColor(
  depthM: number,
  speedMs: number,
  channelMask = 0,
): WaterOpticalSample {
  if (depthM <= WATER_DRY_THRESHOLD_M) {
    return { r: 0, g: 0, b: 0, alpha: 0, transmittance: [1, 1, 1], turbidity: 0 };
  }
  const ch = clamp01(channelMask);
  const tR = Math.exp(-1.15 * depthM);
  const tG = Math.exp(-0.42 * depthM);
  const tB = Math.exp(-0.24 * depthM);

  // River channel (deep saturated blue) vs. overland/floodplain overflow (distinct turbid teal-slate)
  const deepR = 0.09 + (0.04 - 0.09) * ch;
  const deepG = 0.25 + (0.19 - 0.25) * ch;
  const deepB = 0.35 + (0.38 - 0.35) * ch;
  const shalR = 0.23 + (0.16 - 0.23) * ch;
  const shalG = 0.56 + (0.50 - 0.56) * ch;
  const shalB = 0.60 + (0.66 - 0.60) * ch;

  const cleanR = deepR + (shalR - deepR) * tR;
  const cleanG = deepG + (shalG - deepG) * tG;
  const cleanB = deepB + (shalB - deepB) * tB;

  const turbidity = clamp01(Math.max(0, speedMs) / 3.0) * smoothstep(0.03, 0.40, depthM);
  const tMix = turbidity * 0.65;
  const r = cleanR + (0.33 - cleanR) * tMix;
  const g = cleanG + (0.28 - cleanG) * tMix;
  const b = cleanB + (0.19 - cleanB) * tMix;

  const beerAlpha = 1 - Math.exp(-3.4 * depthM);
  const feather = smoothstep(WATER_DRY_THRESHOLD_M, WATER_ALPHA_FEATHER_M, depthM);
  const baseMinAlpha = 0.34 + 0.14 * ch;
  const alpha = clamp01((baseMinAlpha + (0.95 - baseMinAlpha) * beerAlpha) * feather + turbidity * 0.12 * feather);
  return { r, g, b, alpha, transmittance: [tR, tG, tB], turbidity };
}

/**
 * CPU mirror of whitewater & front-only contact foam intensity [0..1].
 * Eliminates the old shallow-sheet shoreFoam veil: foam forms only in rapid flow,
 * at advancing wet/dry fronts (frontFactor), or at barrier/weir drops (barrierStepFactor).
 */
export function computeWaterFoamFactor(
  depthM: number,
  speedMs: number,
  frontFactor = 0,
  barrierStepFactor = 0,
): number {
  if (depthM <= WATER_DRY_THRESHOLD_M) return 0;
  const speed = Math.max(0, speedMs);
  const fastFoam = smoothstep(WATER_FOAM_SPEED_MIN, WATER_FOAM_SPEED_MAX, speed);
  const frontFoam = clamp01(frontFactor) * smoothstep(0.05, 0.25, speed) * 0.58;
  const barrierFoam = clamp01(barrierStepFactor) * 0.72;
  return Math.min(0.92, fastFoam * 0.85 + frontFoam + barrierFoam);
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
