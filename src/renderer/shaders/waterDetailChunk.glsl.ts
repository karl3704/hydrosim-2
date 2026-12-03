import { type QualityPresetId } from '../rendererContracts';

export type WaterQualityTier = 0 | 1 | 2;

export function qualityPresetToWaterTier(preset: QualityPresetId): WaterQualityTier {
  if (preset === 'high') return 2;
  if (preset === 'balanced') return 1;
  return 0;
}

/**
 * Tier-specific GLSL detail chunk using the deterministic 128² RG8 tileable noise texture:
 * - pi5 (tier 0): 1 octave, 1 advection phase, 3 noise texture taps total, no Fresnel
 * - balanced (tier 1): 2 octaves, dual-phase flow streaks, 5 noise texture taps, Fresnel enabled
 * - high (tier 2): 2 octaves + capillary shimmer, dual-phase streaks, 6 noise taps, full Fresnel
 * Contains ZERO hash21 calls across all quality tiers.
 */
export function buildWaterDetailChunk(quality: QualityPresetId): string {
  const tier = qualityPresetToWaterTier(quality);

  const sampleBody =
    tier === 0
      ? /* glsl */ `
  vec2 uv0 = baseUv - vec2(t * adv * 0.048 * flowActive + t * 0.012 * (1.0 - flowActive), 0.0);
  vec2 c0 = texture(uNoiseTex, uv0).rg;
  vec2 cx = texture(uNoiseTex, uv0 + vec2(0.018, 0.0)).rg;
  vec2 cz = texture(uNoiseTex, uv0 + vec2(0.0, 0.018)).rg;
  vec2 grad = vec2(c0.r - cx.r, c0.r - cz.r) * (waveAmp * 4.4);
  float streakVal = c0.g;
  float foamSrc = c0.g * 0.72 + c0.r * 0.28;
  float edgeJit = c0.g - 0.5;
`
      : tier === 1
        ? /* glsl */ `
  float p0 = fract(t * 0.26);
  float p1 = fract(t * 0.26 + 0.5);
  float pBlend = abs(2.0 * p0 - 1.0);
  float stepDist = (adv * 0.16 * flowActive + 0.03 * (1.0 - flowActive));
  vec2 uv0 = baseUv - vec2(p0 * stepDist, 0.0);
  vec2 uv1 = baseUv - vec2(p1 * stepDist, 0.0) + vec2(0.37, 0.29);
  vec2 s0 = texture(uNoiseTex, uv0).rg;
  vec2 s1 = texture(uNoiseTex, uv1).rg;
  vec2 oct = texture(uNoiseTex, uv0 * 2.13 + vec2(0.19, 0.61)).rg;
  vec2 baseMix = mix(s0, s1, pBlend);
  float hC = baseMix.r * 0.68 + oct.r * 0.32;
  float hX = texture(uNoiseTex, uv0 + vec2(0.016, 0.0)).r * 0.68 + oct.g * 0.32;
  float hZ = texture(uNoiseTex, uv0 + vec2(0.0, 0.016)).r * 0.68 + baseMix.g * 0.32;
  vec2 grad = vec2(hC - hX, hC - hZ) * (waveAmp * 4.6);
  float streakVal = baseMix.g * 0.68 + oct.g * 0.32;
  float foamSrc = streakVal * 0.72 + hC * 0.28;
  float edgeJit = baseMix.g - 0.5;
`
        : /* glsl */ `
  float p0 = fract(t * 0.28);
  float p1 = fract(t * 0.28 + 0.5);
  float pBlend = abs(2.0 * p0 - 1.0);
  float stepDist = (adv * 0.17 * flowActive + 0.032 * (1.0 - flowActive));
  vec2 uv0 = baseUv - vec2(p0 * stepDist, 0.0);
  vec2 uv1 = baseUv - vec2(p1 * stepDist, 0.0) + vec2(0.37, 0.29);
  vec2 s0 = texture(uNoiseTex, uv0).rg;
  vec2 s1 = texture(uNoiseTex, uv1).rg;
  vec2 oct0 = texture(uNoiseTex, uv0 * 2.17 + vec2(0.19, 0.61)).rg;
  vec2 oct1 = texture(uNoiseTex, uv1 * 2.17 + vec2(0.53, 0.13)).rg;
  vec2 cMix = mix(s0, s1, pBlend);
  vec2 oMix = mix(oct0, oct1, pBlend);
  float hC = cMix.r * 0.62 + oMix.r * 0.38;
  float hX = texture(uNoiseTex, uv0 + vec2(0.014, 0.0)).r * 0.62 + oMix.g * 0.38;
  float hZ = texture(uNoiseTex, uv0 + vec2(0.0, 0.014)).r * 0.62 + cMix.g * 0.38;
  vec2 grad = vec2(hC - hX, hC - hZ) * (waveAmp * 5.0);
  float streakVal = cMix.g * 0.60 + oMix.g * 0.40;
  float foamSrc = streakVal * 0.74 + hC * 0.26;
  float edgeJit = cMix.g - 0.5;
`;

  const fresnelFn =
    tier === 0
      ? /* glsl */ `
vec3 applyWaterSurfaceReflections(vec3 litBody, vec3 n, vec3 viewDir, vec3 sunDir) {
  vec3 halfVec = normalize(sunDir + viewDir);
  float spec = pow(max(dot(n, halfVec), 0.0), 96.0) * 0.34;
  return litBody + uSunColor * spec;
}
`
      : /* glsl */ `
vec3 applyWaterSurfaceReflections(vec3 litBody, vec3 n, vec3 viewDir, vec3 sunDir) {
  float fresnel = (0.02 + 0.98 * pow(1.0 - clamp(dot(n, viewDir), 0.0, 1.0), 5.0)) * uReflectionsEnabled;
  vec3 reflDir = reflect(-viewDir, n);
  vec3 skyRefl = mix(uFogColor, uSkyColor * 1.12, clamp(reflDir.y * 1.4, 0.0, 1.0));
  vec3 halfVec = normalize(sunDir + viewDir);
  float specPow = mix(96.0, 210.0, uReflectionsEnabled);
  float specStr = mix(0.32, 0.85, uReflectionsEnabled);
  float spec = pow(max(dot(n, halfVec), 0.0), specPow) * specStr;
  return mix(litBody, skyRefl, fresnel * 0.72) + uSunColor * spec;
}
`;

  return /* glsl */ `
#define WATER_QUALITY_TIER ${tier}

struct WaterDetailSample {
  vec2 normalOffset;
  float streak;
  float foamMask;
  float edgeJitter;
  float froude;
};

WaterDetailSample sampleWaterDetail(vec2 worldXZ, vec2 vel, float speed, float depth, float t) {
  float flowActive = smoothstep(0.015, 0.10, speed);
  vec2 dir = flowActive > 0.001 ? vel / max(speed, 1e-4) : vec2(1.0, 0.0);
  vec2 perp = vec2(-dir.y, dir.x);
  vec2 aniso = vec2(dot(worldXZ, dir) * 0.016, dot(worldXZ, perp) * 0.074);
  vec2 iso = worldXZ * 0.036;
  vec2 baseUv = mix(iso, aniso, flowActive);
  float adv = clamp(speed, 0.04, 3.5);
  float froude = speed / sqrt(9.81 * max(depth, 0.004));
  float flowEnergy = clamp(speed * 0.72 + froude * 0.34, 0.0, 1.65);
  float waveAmp = uDetailStrength * (0.048 + 0.135 * flowEnergy) * smoothstep(0.001, 0.004, depth);
${sampleBody}
  vec2 worldGrad = mix(grad, dir * grad.x + perp * grad.y, flowActive);
  float streak = smoothstep(0.40, 0.76, streakVal) * flowActive * smoothstep(0.0015, 0.006, depth);
  float foamMask = smoothstep(0.44, 0.78, foamSrc);
  return WaterDetailSample(worldGrad, streak, foamMask, edgeJit, froude);
}

${fresnelFn}
`;
}

/**
 * Upstream-advected substrate turbidity lookup (16x1 RGBA8 palette * landuse factor)
 * plus 4-stage colorblind-safe Waterways analytical shading with texture patterns.
 */
export const WATER_SUBSTRATE_AND_LAYERS_GLSL = /* glsl */ `
float landuseTurbidityFactor(float luId) {
  int id = clamp(int(round(luId)), 0, 7);
  if (id == 0) return 1.15;
  if (id == 1) return 0.25;
  if (id == 2) return 0.78;
  if (id == 3) return 1.20;
  if (id == 4) return 0.62;
  if (id == 5) return 0.45;
  if (id == 6) return 0.42;
  return 0.80;
}

vec4 sampleUpstreamSubstrateTurbidity(vec2 uv, vec2 vel, float speed, float depth) {
  vec2 domainSpan = max(uGridSize * uCellSize, vec2(1.0));
  vec2 advOffset = clamp(vel * 4.5, vec2(-24.0), vec2(24.0)) / domainSpan;
  vec2 upUv = clamp(uv - advOffset, vec2(0.0), vec2(1.0));
  float matId = clamp(round(texture(uTopSoilTex, upUv).r * 255.0), 0.0, 15.0);
  float luId = round(texture(uLanduseTex, upUv).r * 255.0);
  vec4 sed = texture(uSedimentPaletteTex, vec2((matId + 0.5) / 16.0, 0.5));
  float erodibility = clamp(sed.a * landuseTurbidityFactor(luId), 0.0, 1.0);
  float speedDrive = 1.0 - exp(-1.2 * max(speed, 0.0));
  float isPeat = step(7.5, matId) * step(matId, 8.5);
  float speedWeight = mix(0.12 + 0.88 * speedDrive, 0.38 + 0.62 * speedDrive, isPeat);
  float depthWeight = smoothstep(0.002, 0.16, depth);
  return vec4(sed.rgb, clamp(erodibility * speedWeight * depthWeight, 0.0, 1.0));
}

vec4 shadeWaterwaysLayer(
  vec3 worldPos,
  float depth,
  float speed,
  float channelMask,
  float streak,
  float edgeJitter
) {
  vec3 colSlope = vec3(0.455, 0.663, 0.867);    // #74a9dd Slope runoff
  vec3 colPond = vec3(0.290, 0.561, 0.839);     // #4a8fd6 Ponded rain
  vec3 colOverbank = vec3(0.153, 0.400, 0.722); // #2766b8 Overbank flood
  vec3 colRiver = vec3(0.086, 0.259, 0.478);    // #16427a River channel

  vec3 col;
  float baseAlpha;
  if (channelMask >= 0.5) {
    float bankOutline = smoothstep(0.48, 0.62, channelMask) * (1.0 - smoothstep(0.70, 0.88, channelMask));
    col = mix(colRiver, vec3(0.04, 0.14, 0.30), bankOutline * 0.58);
    col = mix(col, vec3(0.46, 0.70, 0.92), streak * 0.26);
    baseAlpha = 0.94;
  } else if (depth >= 0.05) {
    col = mix(colOverbank, vec3(0.44, 0.70, 0.94), streak * 0.24);
    baseAlpha = 0.88;
  } else if (depth >= 0.005 && speed < 0.05) {
    vec2 cellDot = fract(worldPos.xz * 0.45) - 0.5;
    float dotMask = smoothstep(0.22, 0.14, length(cellDot));
    col = mix(colPond, vec3(0.16, 0.38, 0.66), dotMask * 0.38);
    baseAlpha = 0.80;
  } else {
    col = mix(colSlope, vec3(0.86, 0.94, 1.0), streak * 0.42);
    baseAlpha = 0.72;
  }

  float feather = smoothstep(uDryThreshold, uFeatherDepth, depth + edgeJitter * min(depth * 0.28, 0.0022));
  return vec4(col, clamp(baseAlpha * feather, 0.0, 0.95));
}
`;
