import * as THREE from 'three';

/**
 * GLSL ES 3.0 (WebGL2) geological cross-section curtain shaders:
 * - Exact texelFetch sampling of packed 4-edge RGBA stratigraphy texture & R32F cumulative layer depths
 * - True physical layer thickness mapping via (topY - worldY) / uCurtainExaggeration (no equal-band distortion)
 * - Crisp 5-10 soil horizon stratification + subtle sedimentary bedding lines
 * - Smooth vertical interpolation of saturation (alpha = theta/phi) + phreatic water-table contour glow
 * - Neutral unmodeled bedrock shading below modeled soil column depth
 */

export const CURTAIN_VERTEX_SHADER = /* glsl */ `
in vec4 aCurtainMeta;

out vec2 vUv;
out vec3 vNormal;
out vec3 vWorldPos;
out vec4 vCurtainMeta;

void main() {
  vec4 worldPos = modelMatrix * vec4(position, 1.0);
  vUv = uv;
  vNormal = normalize(mat3(modelMatrix) * normal);
  vWorldPos = worldPos.xyz;
  vCurtainMeta = aCurtainMeta;
  gl_Position = projectionMatrix * viewMatrix * worldPos;
}
`;

export const CURTAIN_FRAGMENT_SHADER = /* glsl */ `
precision highp float;

const int MAX_CURTAIN_LAYERS = 10;

uniform sampler2D uCurtainTex;
uniform sampler2D uLayerDepthTex;
uniform float uLayerCount;
uniform float uCurtainExaggeration;
uniform float uHasLayerDepths;
uniform float uDetailStrength;
uniform vec3 uSunDirection;
uniform vec3 uSunColor;
uniform vec3 uSkyColor;
uniform vec3 uGroundColor;
uniform vec3 uFogColor;
uniform vec2 uFogRange;

in vec2 vUv;
in vec3 vNormal;
in vec3 vWorldPos;
in vec4 vCurtainMeta;

out vec4 fragColor;

vec4 sampleStratum(int c0, int c1, float fx, int row) {
  vec4 a = texelFetch(uCurtainTex, ivec2(c0, row), 0);
  vec4 b = texelFetch(uCurtainTex, ivec2(c1, row), 0);
  return mix(a, b, fx);
}

float sampleCumulativeDepth(int c0, int c1, float fx, int row) {
  float a = texelFetch(uLayerDepthTex, ivec2(c0, row), 0).r;
  float b = texelFetch(uLayerDepthTex, ivec2(c1, row), 0).r;
  return mix(a, b, fx);
}

void main() {
  int colMin = int(round(vCurtainMeta.y));
  int colMax = int(round(vCurtainMeta.z));
  float colF = clamp(vCurtainMeta.x, float(colMin), float(colMax));
  int c0 = clamp(int(floor(colF)), colMin, colMax);
  int c1 = min(c0 + 1, colMax);
  float fx = clamp(colF - float(c0), 0.0, 1.0);

  int nLayers = max(1, min(MAX_CURTAIN_LAYERS, int(round(uLayerCount))));
  int maxL = nLayers - 1;
  // Free map shape (Session 25.1): edge columns outside the map carry zero depth -> no curtain there.
  if (uHasLayerDepths > 0.5 && sampleCumulativeDepth(c0, c1, fx, maxL) < 1e-4) discard;
  int l0 = maxL;
  int l1 = maxL;
  float fy = 1.0;
  bool beyondColumn = false;

  if (uHasLayerDepths > 0.5) {
    float visualDepthM = max(0.0, vCurtainMeta.w - vWorldPos.y);
    float physDepthM = visualDepthM / max(0.001, uCurtainExaggeration);
    float prevBot = 0.0;
    bool found = false;
    for (int i = 0; i < MAX_CURTAIN_LAYERS; i++) {
      if (i >= nLayers) break;
      float dBot = max(prevBot, sampleCumulativeDepth(c0, c1, fx, i));
      if (!found && physDepthM <= dBot + 1e-5) {
        l0 = i;
        l1 = min(i + 1, maxL);
        fy = clamp((physDepthM - prevBot) / max(1e-5, dBot - prevBot), 0.0, 1.0);
        found = true;
      }
      prevBot = dBot;
    }
    beyondColumn = !found && physDepthM > prevBot + 1e-4;
  } else {
    float layerF = clamp(vUv.y, 0.0, 0.9999) * float(nLayers);
    l0 = min(int(floor(layerF)), maxL);
    l1 = min(l0 + 1, maxL);
    fy = fract(layerF);
  }

  vec3 albedo;
  float sat = 0.0;
  if (beyondColumn) {
    // Unmodeled deep bedrock below the simulated soil column (lifted for clear legibility, P2-3)
    albedo = vec3(0.32, 0.31, 0.29);
  } else {
    vec4 s0 = sampleStratum(c0, c1, fx, l0);
    vec4 s1 = sampleStratum(c0, c1, fx, l1);
    albedo = mix(s0.rgb, s1.rgb, smoothstep(0.88, 1.0, fy));
    albedo = mix(albedo, vec3(1.0), 0.14);

    // Subtle sedimentary bedding hairline between distinct horizons
    float hasBelow = step(float(l0) + 0.5, float(maxL));
    float bedding = smoothstep(0.90, 0.98, fy) * hasBelow;
    float strataWave = sin(vWorldPos.y * 2.4 + (vWorldPos.x + vWorldPos.z) * 0.14) * 0.5 + 0.5;
    albedo *= (1.0 - 0.16 * bedding) * (1.0 + uDetailStrength * (strataWave - 0.5) * 0.07);

    // Smooth saturation field (alpha = theta/phi) & luminous phreatic water-table contour
    sat = mix(s0.a, s1.a, fy);
    float phreaticBand = exp(-pow((sat - 0.90) / 0.055, 2.0)) * smoothstep(0.02, 0.08, vUv.y);
    albedo = mix(albedo, vec3(0.18, 0.44, 0.66), smoothstep(0.82, 0.98, sat) * 0.26);
    albedo = mix(albedo, vec3(0.36, 0.74, 0.94), phreaticBand * 0.48);
  }

  vec3 n = normalize(vNormal);
  vec3 sunDir = normalize(uSunDirection);
  vec3 viewDir = normalize(cameraPosition - vWorldPos);
  float ndotl = max(dot(n, sunDir), 0.0);
  vec3 ambient = mix(uGroundColor, uSkyColor, 0.62) * 0.95 + vec3(0.16);
  vec3 diffuse = uSunColor * ndotl * 0.62;
  float wetSpec = pow(max(dot(n, normalize(sunDir + viewDir)), 0.0), 28.0) * smoothstep(0.7, 1.0, sat) * 0.18;

  vec3 color = albedo * (ambient + diffuse) + uSunColor * wetSpec;
  float fogFactor = smoothstep(uFogRange.x, uFogRange.y, length(cameraPosition - vWorldPos));
  fragColor = vec4(mix(color, uFogColor, fogFactor * 0.85), 1.0);
}
`;

export interface GeologyCurtainMaterialParams {
  readonly curtainTex: THREE.DataTexture;
  readonly layerDepthTex: THREE.DataTexture;
  readonly layerCount: number;
  readonly curtainExaggeration: number;
  readonly hasLayerDepths: boolean;
  readonly detailStrength: number;
  readonly maxSpanM: number;
}

export function createGeologyCurtainMaterial(params: GeologyCurtainMaterialParams): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: CURTAIN_VERTEX_SHADER,
    fragmentShader: CURTAIN_FRAGMENT_SHADER,
    polygonOffset: true,
    polygonOffsetFactor: 2,
    polygonOffsetUnits: 2,
    uniforms: {
      uCurtainTex: { value: params.curtainTex },
      uLayerDepthTex: { value: params.layerDepthTex },
      uLayerCount: { value: params.layerCount },
      uCurtainExaggeration: { value: params.curtainExaggeration },
      uHasLayerDepths: { value: params.hasLayerDepths ? 1.0 : 0.0 },
      uDetailStrength: { value: params.detailStrength },
      uSunDirection: { value: new THREE.Vector3(0.55, 0.72, 0.42).normalize() },
      uSunColor: { value: new THREE.Color(0xfff6e5) },
      uSkyColor: { value: new THREE.Color(0xaecae6) },
      uGroundColor: { value: new THREE.Color(0x4b463c) },
      uFogColor: { value: new THREE.Color(0xcfe0ee) },
      uFogRange: { value: new THREE.Vector2(params.maxSpanM * 1.15, params.maxSpanM * 4.0) },
    },
  });
}
