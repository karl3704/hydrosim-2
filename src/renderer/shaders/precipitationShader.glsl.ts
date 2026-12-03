import * as THREE from 'three';

/** Standard environmental lapse rate matching src/core/v2/snow.ts (0.0065 C / m). */
export const PRECIP_LAPSE_RATE_C_PER_M = 0.0065;
/** Rain-to-snow transition air temperature threshold [C]. */
export const PRECIP_SNOW_THRESHOLD_C = 0.5;
/** Minimum rainfall intensity [mm/h] to render falling precipitation streaks. */
export const PRECIP_MIN_VISIBLE_MM_HR = 0.25;

/**
 * Maps rainfall intensity [mm/h] to a smooth logarithmic perceptual visual factor in [0, 1].
 * Drizzle (~5 mm/h) -> ~0.27, moderate rain (16 mm/h) -> ~0.54, cloudburst (75+ mm/h) -> 1.0.
 */
export function computeRainVisualIntensity(rainMmPerHr: number): number {
  if (!Number.isFinite(rainMmPerHr) || rainMmPerHr < PRECIP_MIN_VISIBLE_MM_HR) return 0;
  const clamped = Math.min(120, rainMmPerHr);
  const norm = Math.log(1 + clamped / 4) / Math.log(1 + 75 / 4);
  return Math.max(0, Math.min(1, norm));
}

/**
 * Computes the world elevation [m] above which falling precipitation transitions to snow
 * using the elevation lapse T(z) = airTempC - 0.0065 * (z - refElevationM) <= 0.5 C.
 */
export function computeSnowlineElevationM(
  airTempC: number,
  refElevationM = 0,
  lapseRateCPerM = PRECIP_LAPSE_RATE_C_PER_M,
): number {
  if (!Number.isFinite(airTempC) || !Number.isFinite(refElevationM) || lapseRateCPerM <= 0) {
    return Number.POSITIVE_INFINITY;
  }
  return refElevationM + (airTempC - PRECIP_SNOW_THRESHOLD_C) / lapseRateCPerM;
}

export const PRECIPITATION_VERTEX_SHADER = /* glsl */ `
in vec3 aOrigin;
in float aEndFlag;
in float aSeed;
in float aSpeed;

uniform float uTime;
uniform float uIntensity;
uniform float uBoxBaseY;
uniform float uBoxHeight;
uniform float uStreakLength;
uniform float uSnowlineY;
uniform vec2 uWindOffset;
uniform float uVerticalExaggeration;

out float vEndFlag;
out float vSnowMix;
out float vHeightFade;

void main() {
  // Estimate snow fraction at this column's animated altitude
  float basePhase = fract(aOrigin.y - uTime * aSpeed * 0.28);
  float probeY = uBoxBaseY + basePhase * uBoxHeight;
  float worldElevM = probeY / max(0.01, uVerticalExaggeration);
  float snowMix = smoothstep(uSnowlineY - 22.0, uSnowlineY + 22.0, worldElevM);

  // Rain falls briskly along wind slant; snow drifts slowly with gentle lateral sway
  float fallSpeed = mix(aSpeed, aSpeed * 0.24, snowMix);
  float phase = fract(aOrigin.y - uTime * fallSpeed);
  float yHead = uBoxBaseY + phase * uBoxHeight;

  float sway = sin(uTime * 1.6 + aSeed * 6.2831853) * (3.2 * snowMix);
  float swayZ = cos(uTime * 1.25 + aSeed * 9.424778) * (2.2 * snowMix);
  vec2 drift = mix(uWindOffset, uWindOffset * 0.45, snowMix);

  float streakLen = mix(uStreakLength * (0.72 + 0.56 * uIntensity), max(2.4, uStreakLength * 0.22), snowMix);
  vec3 headPos = vec3(aOrigin.x + sway, yHead, aOrigin.z + swayZ);
  vec3 tailPos = headPos + vec3(-drift.x * streakLen, streakLen, -drift.y * streakLen);
  vec3 worldPos = mix(tailPos, headPos, aEndFlag);

  vEndFlag = aEndFlag;
  vSnowMix = snowMix;
  // Softly fade streaks entering the top ceiling and near the domain floor
  vHeightFade = smoothstep(0.0, 0.08, phase) * smoothstep(1.0, 0.86, phase);

  gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
}
`;

export const PRECIPITATION_FRAGMENT_SHADER = /* glsl */ `
precision highp float;

uniform float uIntensity;
uniform float uOpacityScale;
uniform vec3 uRainColor;
uniform vec3 uSnowColor;

in float vEndFlag;
in float vSnowMix;
in float vHeightFade;
out vec4 fragColor;

void main() {
  // Tapered streak gradient: airy transparent tail -> crisp translucent tip
  float rainTaper = mix(0.14, 1.0, vEndFlag);
  float taper = mix(rainTaper, 0.92, vSnowMix);
  float rainAlpha = mix(0.36, 0.78, uIntensity) * taper;
  float snowAlpha = mix(0.55, 0.92, uIntensity) * taper;
  float alpha = mix(rainAlpha, snowAlpha, vSnowMix) * vHeightFade * uOpacityScale;
  if (alpha <= 0.01) discard;

  vec3 color = mix(uRainColor, uSnowColor, vSnowMix);
  fragColor = vec4(color, alpha);
}
`;

export function createPrecipitationShaderMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: PRECIPITATION_VERTEX_SHADER,
    fragmentShader: PRECIPITATION_FRAGMENT_SHADER,
    transparent: true,
    depthTest: true,
    depthWrite: false,
    uniforms: {
      uTime: { value: 0 },
      uIntensity: { value: 0 },
      uOpacityScale: { value: 1.0 },
      uBoxBaseY: { value: 0 },
      uBoxHeight: { value: 180 },
      uStreakLength: { value: 16 },
      uSnowlineY: { value: 1e6 },
      uWindOffset: { value: new THREE.Vector2(0.16, 0.07) },
      uVerticalExaggeration: { value: 1.0 },
      uRainColor: { value: new THREE.Color(0xdcecf8) },
      uSnowColor: { value: new THREE.Color(0xf8fbff) },
    },
  });
}
