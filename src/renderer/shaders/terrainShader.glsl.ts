import * as THREE from 'three';
import { mapLayerModeToUniform, type MapLayerMode } from '../mapLayers';
import { OVERLAY_LAYER_GLSL_CHUNK } from './overlayChunk.glsl';
import { WET_FILM_GLSL_CHUNK } from './wetFilmChunk.glsl';

/**
 * GLSL ES 3.0 (WebGL2) terrain shaders for smooth height-displaced chunked terrain:
 * - Exact R32F texelFetch displacement + central-difference analytical normals (zero chunk seams)
 * - Bilinear landuse/slope-rock base color + multi-octave procedural world-space micro-noise
 * - Live wet-soil surface-moisture darkening, 0.1–5 mm glossy wet-film overlay & alpine snowpack
 * - Hemisphere + directional sun lighting, aerial perspective fog, and optional hovered-cell highlight
 */

export const TERRAIN_VERTEX_SHADER = /* glsl */ `
in vec2 aGridCoord;
in float aSkirtDrop;

uniform sampler2D uElevationTex;
uniform vec2 uGridSize;
uniform float uCellSize;
uniform float uVerticalExaggeration;

out vec2 vUv;
out vec3 vWorldPos;
out vec3 vNormal;
out vec2 vGridCoord;

float fetchElevation(ivec2 cell, ivec2 maxCell) {
  ivec2 clamped = clamp(cell, ivec2(0), maxCell);
  return texelFetch(uElevationTex, clamped, 0).r * uVerticalExaggeration;
}

void main() {
  ivec2 maxCell = ivec2(round(uGridSize)) - ivec2(1);
  ivec2 cell = ivec2(round(aGridCoord));
  float hCenter = fetchElevation(cell, maxCell);

  ivec2 leftCell = ivec2(max(cell.x - 1, 0), cell.y);
  ivec2 rightCell = ivec2(min(cell.x + 1, maxCell.x), cell.y);
  ivec2 downCell = ivec2(cell.x, max(cell.y - 1, 0));
  ivec2 upCell = ivec2(cell.x, min(cell.y + 1, maxCell.y));

  float spanX = float(max(1, rightCell.x - leftCell.x)) * uCellSize;
  float spanZ = float(max(1, upCell.y - downCell.y)) * uCellSize;

  float dzdx = (fetchElevation(rightCell, maxCell) - fetchElevation(leftCell, maxCell)) / spanX;
  float dzdz = (fetchElevation(upCell, maxCell) - fetchElevation(downCell, maxCell)) / spanZ;

  vec3 displaced = vec3(position.x, hCenter - aSkirtDrop, position.z);
  vec4 worldPos = modelMatrix * vec4(displaced, 1.0);

  vUv = uv;
  vWorldPos = worldPos.xyz;
  vNormal = normalize(vec3(-dzdx, 1.0, -dzdz));
  vGridCoord = aGridCoord;

  gl_Position = projectionMatrix * viewMatrix * worldPos;
}
`;

export const TERRAIN_FRAGMENT_SHADER = /* glsl */ `
precision highp float;

uniform sampler2D uBaseColorTex;
uniform sampler2D uMoistureTex;
uniform sampler2D uSnowTex;
uniform sampler2D uFlowTex;
uniform sampler2D uOverlayTex;
uniform sampler2D uBedrockTex;
uniform vec2 uGridSize;
uniform float uTime;
uniform vec3 uSunDirection;
uniform vec3 uSunColor;
uniform vec3 uSkyColor;
uniform vec3 uGroundColor;
uniform vec3 uFogColor;
uniform vec2 uFogRange;
uniform float uDetailNoiseStrength;
uniform float uMapLayerMode;
uniform float uHasOverlay;
uniform float uHasBedrock;
uniform vec4 uSelectionRect;
uniform float uHasSelection;
uniform vec2 uHoveredCell;
uniform float uHasHoveredCell;
uniform float uBrushRadius;

in vec2 vUv;
in vec3 vWorldPos;
in vec3 vNormal;
in vec2 vGridCoord;

out vec4 fragColor;

float hash21(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float fbmNoise(vec2 p) {
  float value = 0.0;
  float amp = 0.55;
  value += amp * valueNoise(p);
  p = p * 2.07 + vec2(13.7, 7.1);
  amp *= 0.5;
  value += amp * valueNoise(p);
  p = p * 2.13 + vec2(5.3, 19.4);
  amp *= 0.5;
  value += amp * valueNoise(p);
  return value;
}

${WET_FILM_GLSL_CHUNK}
${OVERLAY_LAYER_GLSL_CHUNK}

void main() {
  vec3 normal = normalize(vNormal);
  vec4 baseSample = texture(uBaseColorTex, vUv);
  if (baseSample.a < 0.5) discard; // outside a free map shape (Session 25.1)
  vec3 albedo = baseSample.rgb;

  // Procedural world-space micro-noise for organic surface detail at close range
  float micro = (fbmNoise(vWorldPos.xz * 0.22) - 0.5) * 2.0;
  float strata = sin(vWorldPos.y * 1.45 + micro * 1.2) * 0.5 + 0.5;
  float slope = clamp(1.0 - normal.y, 0.0, 1.0);
  float rockFactor = smoothstep(0.10, 0.35, slope);

  float detailMod = 1.0 + uDetailNoiseStrength * (micro * 0.10 + rockFactor * (strata - 0.5) * 0.08);
  albedo *= detailMod;

  // Live wet-soil surface-moisture darkening & subtle saturation sheen
  float moisture = clamp(texture(uMoistureTex, vUv).r, 0.0, 1.0);
  float wetDarken = 1.0 - 0.42 * moisture;
  albedo *= vec3(wetDarken * (1.0 + 0.08 * moisture), wetDarken * (1.0 + 0.04 * moisture), wetDarken);

  // Live alpine snowpack cover from arena.snowSwe with natural cliff shedding & snowline breakup
  float snowNorm = clamp(texture(uSnowTex, vUv).r, 0.0, 1.0);
  float cliffShed = 1.0 - smoothstep(0.32, 0.58, slope) * 0.72;
  float snowNoise = clamp(snowNorm + micro * 0.03 * step(0.005, snowNorm), 0.0, 1.0);
  float snowMask = clamp(smoothstep(0.015, 0.24, snowNoise) * cliffShed, 0.0, 1.0);
  vec3 snowAlbedo = vec3(0.93, 0.95, 0.98) * (0.98 + micro * 0.025 * uDetailNoiseStrength);
  albedo = mix(albedo, snowAlbedo, snowMask);

  // Subtle normal perturbation from micro-detail
  vec3 litNormal = normalize(normal + vec3(micro * 0.045 * uDetailNoiseStrength, 0.0, -micro * 0.045 * uDetailNoiseStrength));

  vec3 sunDir = normalize(uSunDirection);
  vec3 viewDir = normalize(cameraPosition - vWorldPos);
  vec3 color;
  if (uMapLayerMode > 0.5) {
    // Neutral Swiss warm-paper hillshade (#efece6) for analytical map layers (1=waterways, 2=soilMoisture, 3=subsurface)
    float hillNdotL = max(dot(normal, sunDir), 0.0);
    float shade = clamp(0.76 + 0.26 * hillNdotL - slope * 0.14, 0.62, 1.04);
    if (uMapLayerMode < 1.5) {
      color = vec3(0.937, 0.925, 0.902) * shade;
      color = applyWetFilmShading(color, normal, viewDir, sunDir, vWorldPos, vGridCoord, 0.0);
    } else if (uMapLayerMode < 2.5) {
      color = shadeSoilMoistureOverlay(shade, vUv, vGridCoord);
    } else {
      color = shadeSubsurfaceOverlay(shade, vGridCoord, vWorldPos);
    }
  } else {
    float ndotl = max(dot(litNormal, sunDir), 0.0);
    float hemiFactor = clamp(litNormal.y * 0.5 + 0.5, 0.0, 1.0);
    vec3 groundAmb = mix(uGroundColor, vec3(0.68, 0.76, 0.86), snowMask * 0.72);
    vec3 ambient = mix(groundAmb, uSkyColor, hemiFactor) * (0.58 + 0.14 * snowMask);
    vec3 diffuse = uSunColor * ndotl * 0.92;
    vec3 halfVec = normalize(sunDir + viewDir);
    float specPow = mix(14.0, 48.0, moisture);
    float wetSpec = pow(max(dot(litNormal, halfVec), 0.0), specPow) * smoothstep(0.45, 1.0, moisture) * 0.24 * (1.0 - snowMask);
    float snowSpec = pow(max(dot(litNormal, halfVec), 0.0), 32.0) * snowMask * 0.14;
    color = albedo * (ambient + diffuse) + uSunColor * (wetSpec + snowSpec);
    color = applyWetFilmShading(color, litNormal, viewDir, sunDir, vWorldPos, vGridCoord, snowMask);
  }

  // Optional inspected column / rectangular area outline
  color = applySelectionRectHighlight(color, vGridCoord);

  // Optional editor cell / brush radius preview highlight
  if (uHasHoveredCell > 0.5) {
    if (uBrushRadius > 0.75) {
      float radial = length(vGridCoord - uHoveredCell);
      float bw = max(0.25, uBrushRadius * 0.08);
      float ring = smoothstep(uBrushRadius + bw, uBrushRadius, radial)
                 * smoothstep(uBrushRadius - bw * 2.0, uBrushRadius - bw * 0.5, radial);
      float fill = smoothstep(uBrushRadius + 0.15, uBrushRadius - 0.35, radial);
      color = mix(color, vec3(0.22, 0.74, 0.97), fill * 0.16);
      color = mix(color, vec3(0.98, 0.86, 0.28), ring * 0.8);
    } else {
      vec2 cellDelta = abs(vGridCoord - uHoveredCell);
      float dist = max(cellDelta.x, cellDelta.y);
      float ring = smoothstep(0.65, 0.45, dist) * smoothstep(0.25, 0.40, dist);
      color = mix(color, vec3(0.98, 0.86, 0.28), ring * 0.65);
    }
  }

  // Distance atmospheric aerial perspective fog
  float camDist = length(cameraPosition - vWorldPos);
  float fogFactor = smoothstep(uFogRange.x, uFogRange.y, camDist);
  color = mix(color, uFogColor, fogFactor * 0.85);

  fragColor = vec4(color, 1.0);
}
`;

export interface TerrainMaterialParams {
  readonly elevationTex: THREE.DataTexture;
  readonly baseColorTex: THREE.DataTexture;
  readonly moistureTex: THREE.DataTexture;
  readonly snowTex: THREE.DataTexture;
  readonly flowTex: THREE.DataTexture;
  readonly overlayTex: THREE.DataTexture;
  readonly bedrockTex: THREE.DataTexture;
  readonly nx: number;
  readonly ny: number;
  readonly dx: number;
  readonly verticalExaggeration: number;
  readonly detailNoiseStrength: number;
  readonly mapLayerMode?: MapLayerMode;
}

export function createTerrainShaderMaterial(params: TerrainMaterialParams): THREE.ShaderMaterial {
  const maxSpan = Math.max(params.nx, params.ny) * params.dx;
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: TERRAIN_VERTEX_SHADER,
    fragmentShader: TERRAIN_FRAGMENT_SHADER,
    uniforms: {
      uElevationTex: { value: params.elevationTex },
      uBaseColorTex: { value: params.baseColorTex },
      uMoistureTex: { value: params.moistureTex },
      uSnowTex: { value: params.snowTex },
      uFlowTex: { value: params.flowTex },
      uOverlayTex: { value: params.overlayTex },
      uBedrockTex: { value: params.bedrockTex },
      uGridSize: { value: new THREE.Vector2(params.nx, params.ny) },
      uCellSize: { value: params.dx },
      uTime: { value: 0 },
      uVerticalExaggeration: { value: params.verticalExaggeration },
      uSunDirection: { value: new THREE.Vector3(0.55, 0.72, 0.42).normalize() },
      uSunColor: { value: new THREE.Color(0xfff6e5) },
      uSkyColor: { value: new THREE.Color(0xaecae6) },
      uGroundColor: { value: new THREE.Color(0x4b463c) },
      uFogColor: { value: new THREE.Color(0xcfe0ee) },
      uFogRange: { value: new THREE.Vector2(maxSpan * 1.1, maxSpan * 3.8) },
      uDetailNoiseStrength: { value: params.detailNoiseStrength },
      uMapLayerMode: { value: mapLayerModeToUniform(params.mapLayerMode ?? 'realistic') },
      uHasOverlay: { value: 0.0 },
      uHasBedrock: { value: 0.0 },
      uSelectionRect: { value: new THREE.Vector4(-1, -1, -1, -1) },
      uHasSelection: { value: 0.0 },
      uHoveredCell: { value: new THREE.Vector2(-1, -1) },
      uHasHoveredCell: { value: 0.0 },
      uBrushRadius: { value: 0.5 },
    },
  });
}
