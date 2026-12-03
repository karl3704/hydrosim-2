import { type QualityPresetId } from '../rendererContracts';

export type WaterQualityTier = 0 | 1 | 2;

export function qualityPresetToWaterTier(preset: QualityPresetId): WaterQualityTier {
  if (preset === 'high') return 2;
  if (preset === 'balanced') return 1;
  return 0;
}

/**
 * Tier-specific GLSL detail chunk using direction-stable two-phase flow-map sampling
 * on the deterministic 128² RG8 tileable noise texture (NO world-origin UV rotation):
 * - pi5 (tier 0): dual-phase 2-point directional LIC, 4 noise texture taps total, no Fresnel
 * - balanced (tier 1): dual-phase 2.5-point directional LIC, 5 noise taps, Fresnel enabled
 * - high (tier 2): dual-phase 3-point directional LIC, 6 noise taps, full Fresnel
 * Contains ZERO hash21 calls across all quality tiers.
 */
export function buildWaterDetailChunk(quality: QualityPresetId): string {
  const tier = qualityPresetToWaterTier(quality);

  const sampleBody =
    tier === 0
      ? /* glsl */ `
  vec2 s0a = texture(uNoiseTex, uv0).rg;
  vec2 s0b = texture(uNoiseTex, uv0 - anisoStep).rg;
  vec2 s1a = texture(uNoiseTex, uv1).rg;
  vec2 s1b = texture(uNoiseTex, uv1 - anisoStep).rg;
  vec2 c0 = (s0a + s0b) * 0.5;
  vec2 c1 = (s1a + s1b) * 0.5;
  vec2 cMix = mix(c0, c1, pBlend);
  float dAlong = mix(s0a.r - s0b.r, s1a.r - s1b.r, pBlend);
  float dPerp = (cMix.r - cMix.g) * 0.85;
  vec2 worldGrad = (dir * dAlong + perp * dPerp) * (waveAmp * 4.4);
  float streakVal = cMix.g;
  float foamSrc = cMix.g * 0.72 + cMix.r * 0.28;
  float edgeJit = cMix.g - 0.5;
`
      : tier === 1
        ? /* glsl */ `
  vec2 s0a = texture(uNoiseTex, uv0).rg;
  vec2 s0b = texture(uNoiseTex, uv0 - anisoStep).rg;
  vec2 s1a = texture(uNoiseTex, uv1).rg;
  vec2 s1b = texture(uNoiseTex, uv1 - anisoStep).rg;
  vec2 uvDom = pBlend < 0.5 ? uv0 : uv1;
  float domW = abs(2.0 * pBlend - 1.0);
  vec2 sDom = texture(uNoiseTex, uvDom + anisoStep).rg;
  vec2 c0 = (s0a + s0b) * 0.5;
  vec2 c1 = (s1a + s1b) * 0.5;
  vec2 cBase = mix(c0, c1, pBlend);
  vec2 cMix = mix(cBase, cBase * 0.68 + sDom * 0.32, domW);
  float dAlong = mix(s0a.r - s0b.r, s1a.r - s1b.r, pBlend);
  float dPerp = (cMix.r - cMix.g) * 0.90;
  vec2 worldGrad = (dir * dAlong + perp * dPerp) * (waveAmp * 4.6);
  float streakVal = cMix.g;
  float foamSrc = cMix.g * 0.72 + cMix.r * 0.28;
  float edgeJit = cMix.g - 0.5;
`
        : /* glsl */ `
  vec2 s0m = texture(uNoiseTex, uv0 - anisoStep).rg;
  vec2 s0c = texture(uNoiseTex, uv0).rg;
  vec2 s0p = texture(uNoiseTex, uv0 + anisoStep).rg;
  vec2 s1m = texture(uNoiseTex, uv1 - anisoStep).rg;
  vec2 s1c = texture(uNoiseTex, uv1).rg;
  vec2 s1p = texture(uNoiseTex, uv1 + anisoStep).rg;
  vec2 c0 = s0m * 0.30 + s0c * 0.40 + s0p * 0.30;
  vec2 c1 = s1m * 0.30 + s1c * 0.40 + s1p * 0.30;
  vec2 cMix = mix(c0, c1, pBlend);
  float dAlong = mix(s0p.r - s0m.r, s1p.r - s1m.r, pBlend);
  float dPerp = (cMix.r - cMix.g) * 0.95;
  vec2 worldGrad = (dir * dAlong + perp * dPerp) * (waveAmp * 5.0);
  float streakVal = cMix.g;
  float foamSrc = cMix.g * 0.74 + cMix.r * 0.26;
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
  float adv = clamp(speed, 0.04, 3.5);
  float p0 = fract(t * 0.34);
  float p1 = fract(t * 0.34 + 0.5);
  float pBlend = abs(2.0 * p0 - 1.0);
  vec2 flowDisp = dir * (adv * flowActive * 0.14);
  vec2 stillDrift = vec2(0.014, 0.009) * (1.0 - flowActive);
  vec2 baseUv = worldXZ * 0.032;
  vec2 uv0 = baseUv - (flowDisp + stillDrift) * (p0 - 0.5);
  vec2 uv1 = baseUv - (flowDisp + stillDrift) * (p1 - 0.5) + vec2(0.37, 0.29);
  vec2 anisoStep = dir * (0.036 * flowActive + 0.012 * (1.0 - flowActive));
  float froude = speed / sqrt(9.81 * max(depth, 0.004));
  float flowEnergy = clamp(speed * 0.72 + froude * 0.34, 0.0, 1.65);
  float waveAmp = uDetailStrength * (0.048 + 0.135 * flowEnergy) * smoothstep(0.001, 0.004, depth);
${sampleBody}
  float streak = smoothstep(0.42, 0.72, streakVal) * flowActive * smoothstep(0.0015, 0.006, depth);
  float foamMask = smoothstep(0.44, 0.78, foamSrc);
  return WaterDetailSample(worldGrad, streak, foamMask, edgeJit, froude);
}

${fresnelFn}
`;
}

/**
 * Upstream-advected substrate turbidity lookup (16x1 RGBA8 palette * landuse factor)
 * plus 4-stage colorblind-safe Waterways analytical shading with crisp non-cloud patterns.
 */
export const WATER_SUBSTRATE_AND_LAYERS_GLSL = /* glsl */ `
float landuseTurbidityFactor(float luId) {
  int id = clamp(int(round(luId)), 0, 7);
  float f = 0.80;
  if (id == 0) f = 0.85;
  else if (id == 1) f = 0.25;
  else if (id == 2) f = 0.78;
  else if (id == 3) f = 1.20;
  else if (id == 4) f = 0.62;
  else if (id == 5) f = 0.45;
  else if (id == 6) f = 0.42;
  return f;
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
  float depthWeight = smoothstep(0.003, 0.05, depth);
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

  vec3 col = colSlope;
  float baseAlpha = 0.78;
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
    baseAlpha = 0.82;
  } else {
    col = mix(colSlope, vec3(0.28, 0.49, 0.74), streak * 0.36);
    baseAlpha = 0.78;
  }

  float feather = smoothstep(uDryThreshold, uFeatherDepth, depth + edgeJitter * min(depth * 0.28, 0.0022));
  return vec4(col, clamp(baseAlpha * feather, 0.0, 0.95));
}

vec4 shadeOverlayWaterOutline(float depth, float channelMask, float edgeFactor) {
  float depthMask = smoothstep(0.002, 0.012, depth);
  float shoreHalo = smoothstep(0.08, 0.42, edgeFactor) * depthMask;
  float shoreCore = smoothstep(0.32, 0.70, edgeFactor) * depthMask;
  float bankBand = smoothstep(0.24, 0.48, channelMask) * (1.0 - smoothstep(0.56, 0.82, channelMask)) * smoothstep(0.004, 0.025, depth);
  float bankCore = smoothstep(0.38, 0.50, channelMask) * (1.0 - smoothstep(0.54, 0.68, channelMask)) * smoothstep(0.004, 0.025, depth);
  float halo = max(shoreHalo, bankBand);
  float core = max(shoreCore, bankCore);
  float fill = smoothstep(0.015, 0.08, depth) * 0.14;
  float alpha = clamp(max(max(halo * 0.92, core * 0.96), fill), 0.0, 0.96);
  vec3 haloCol = vec3(0.957, 0.945, 0.918); // #f4f1ea high-contrast warm halo (>= 3:1 on all 5 soil/gw steps)
  vec3 coreCol = vec3(0.043, 0.141, 0.278); // #0b2447 crisp dark shoreline core
  vec3 fillCol = vec3(0.86, 0.92, 0.96);
  vec3 col = mix(fillCol, haloCol, clamp(halo * 1.15, 0.0, 1.0));
  col = mix(col, coreCol, clamp(core * 0.72, 0.0, 0.72));
  return vec4(col, alpha);
}
`;
