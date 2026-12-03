import { WATER_DRY_THRESHOLD_M } from '../waterMath';

/** Wet-film depth ramp bounds in meters (0.1 mm – 5 mm rendered directly in the terrain shader). */
export const WET_FILM_MIN_DEPTH_M = WATER_DRY_THRESHOLD_M;
export const WET_FILM_FULL_DEPTH_M = 0.005;

function clamp01(v: number): number { return v < 0 ? 0 : v > 1 ? 1 : v; }

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

/**
 * CPU mirror of the terrain-shader wet-film visibility strength [0..1] for thin overland flow (0.1–5 mm).
 * Overlaps cleanly with the 3D water mesh (ramping in above ~3 mm) so no dry gap forms on slopes.
 */
export function computeWetFilmVisibility(depthM: number): number {
  if (!Number.isFinite(depthM) || depthM <= 5e-5) return 0;
  if (depthM < WET_FILM_MIN_DEPTH_M) {
    return 0.34 * smoothstep(5e-5, WET_FILM_MIN_DEPTH_M, depthM);
  }
  return 0.34 + 0.50 * smoothstep(WET_FILM_MIN_DEPTH_M, WET_FILM_FULL_DEPTH_M, depthM);
}

/**
 * GLSL ES 3.0 chunk injected into the terrain fragment shader.
 * Samples live RGBA32F flow depth/velocity to shade 0.1–5 mm surface films with darkened wet soil,
 * cool glossy sky sheen, and subtle flow-aligned streaks — zero extra geometry and zero z-clipping.
 */
export const WET_FILM_GLSL_CHUNK = /* glsl */ `
vec4 sampleTerrainFlow(vec2 gridCoord) {
  ivec2 maxC = ivec2(round(uGridSize)) - ivec2(1);
  if (uDetailNoiseStrength <= 0.5) {
    ivec2 c = clamp(ivec2(round(gridCoord)), ivec2(0), maxC);
    return texelFetch(uFlowTex, c, 0);
  }
  vec2 clampedG = clamp(gridCoord, vec2(0.0), vec2(maxC));
  ivec2 c0 = ivec2(floor(clampedG));
  ivec2 c1 = min(c0 + ivec2(1), maxC);
  vec2 f = fract(clampedG);
  vec4 f00 = texelFetch(uFlowTex, c0, 0);
  vec4 f10 = texelFetch(uFlowTex, ivec2(c1.x, c0.y), 0);
  vec4 f01 = texelFetch(uFlowTex, ivec2(c0.x, c1.y), 0);
  vec4 f11 = texelFetch(uFlowTex, c1, 0);
  return mix(mix(f00, f10, f.x), mix(f01, f11, f.x), f.y);
}

float computeWetFilmStrength(float h) {
  if (h <= 0.00005) return 0.0;
  if (h < 0.0001) return 0.34 * smoothstep(0.00005, 0.0001, h);
  return 0.34 + 0.50 * smoothstep(0.0001, 0.005, h);
}

vec3 applyWetFilmShading(
  vec3 litColor,
  vec3 litNormal,
  vec3 viewDir,
  vec3 sunDir,
  vec3 worldPos,
  vec2 gridCoord,
  float snowMask
) {
  vec4 flow = sampleTerrainFlow(gridCoord);
  float h = max(0.0, flow.r);
  if (uMapLayerMode > 0.5) {
    float filmW = computeWetFilmStrength(h);
    if (filmW <= 0.001) return litColor;
    float speedW = flow.a;
    float streakW = 0.0;
    if (speedW > 0.015) {
      vec2 dirW = flow.gb / max(speedW, 1e-4);
      vec2 perpW = vec2(-dirW.y, dirW.x);
      float wv = sin(dot(worldPos.xz, perpW) * 3.4) * 0.5 + 0.5;
      float dr = sin(dot(worldPos.xz, dirW) * 1.2 - uTime * (1.8 + min(speedW, 2.0) * 1.6)) * 0.5 + 0.5;
      streakW = wv * dr * smoothstep(0.015, 0.25, speedW);
    }
    vec3 slopeCol = mix(vec3(0.455, 0.663, 0.867), vec3(0.84, 0.93, 0.99), streakW * 0.45);
    return mix(litColor, slopeCol, clamp(filmW * 0.78, 0.0, 0.72));
  }
  float film = computeWetFilmStrength(h) * (1.0 - snowMask * 0.85);
  if (film <= 0.001) return litColor;

  // Darken wet ground slightly & tint gently toward cool sky-water sheen so 0.3-2 mm reads clearly wet
  vec3 wetTint = mix(litColor * mix(1.0, 0.64, film), vec3(0.18, 0.34, 0.42), film * 0.28);

  // Subtle flow-aligned sheen streaks along local velocity (zero extra hash calls)
  float speed = flow.a;
  float streak = 0.0;
  if (speed > 0.02) {
    vec2 dir = flow.gb / max(speed, 1e-4);
    vec2 perp = vec2(-dir.y, dir.x);
    float across = dot(worldPos.xz, perp);
    float along = dot(worldPos.xz, dir);
    float wave = sin(across * 3.8 + sin(along * 0.7) * 1.1) * 0.5 + 0.5;
    float drift = sin(along * 1.4 - uTime * (1.8 + min(speed, 2.0) * 1.6)) * 0.5 + 0.5;
    streak = wave * drift * smoothstep(0.02, 0.35, speed) * film * 0.14;
  }

  // Glossy grazing Fresnel + crisp wet sun glint
  float ndotv = clamp(dot(litNormal, viewDir), 0.0, 1.0);
  float filmFresnel = pow(1.0 - ndotv, 3.0) * film * 0.42;
  vec3 skySheen = mix(uSkyColor * 0.92, vec3(0.62, 0.78, 0.88), 0.4);
  vec3 halfVec = normalize(sunDir + viewDir);
  float glint = pow(max(dot(litNormal, halfVec), 0.0), 84.0) * film * 0.38;

  vec3 outCol = mix(wetTint, skySheen, clamp(filmFresnel + streak, 0.0, 0.55));
  return outCol + uSunColor * glint;
}
`;
