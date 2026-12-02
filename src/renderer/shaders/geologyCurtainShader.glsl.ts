import * as THREE from 'three';

/**
 * GLSL ES 3.0 (WebGL2) geological cross-section curtain shaders:
 * - Exact texelFetch sampling of packed 4-edge RGBA stratigraphy texture with zero cross-corner bleed
 * - Crisp 5-10 soil horizon stratification + subtle sedimentary bedding lines
 * - Smooth vertical interpolation of saturation (alpha = theta/phi) + phreatic water-table contour glow
 * - Hemisphere + directional sun shading + aerial perspective fog matching TerrainMesh
 */

export const CURTAIN_VERTEX_SHADER = /* glsl */ `
in vec3 aCurtainMeta;

out vec2 vUv;
out vec3 vNormal;
out vec3 vWorldPos;
out vec3 vCurtainMeta;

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

uniform sampler2D uCurtainTex;
uniform float uLayerCount;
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
in vec3 vCurtainMeta;

out vec4 fragColor;

vec4 sampleStratum(int c0, int c1, float fx, int row) {
  vec4 a = texelFetch(uCurtainTex, ivec2(c0, row), 0);
  vec4 b = texelFetch(uCurtainTex, ivec2(c1, row), 0);
  return mix(a, b, fx);
}

void main() {
  int colMin = int(round(vCurtainMeta.y));
  int colMax = int(round(vCurtainMeta.z));
  float colF = clamp(vCurtainMeta.x, float(colMin), float(colMax));
  int c0 = clamp(int(floor(colF)), colMin, colMax);
  int c1 = min(c0 + 1, colMax);
  float fx = clamp(colF - float(c0), 0.0, 1.0);

  int maxL = max(0, int(round(uLayerCount)) - 1);
  float layerF = clamp(vUv.y, 0.0, 0.9999) * uLayerCount;
  int l0 = min(int(floor(layerF)), maxL);
  int l1 = min(l0 + 1, maxL);
  float fy = fract(layerF);

  vec4 s0 = sampleStratum(c0, c1, fx, l0);
  vec4 s1 = sampleStratum(c0, c1, fx, l1);
  vec3 albedo = mix(s0.rgb, s1.rgb, smoothstep(0.86, 1.0, fy));

  // Subtle sedimentary bedding hairline between distinct horizons
  float hasBelow = step(float(l0) + 0.5, float(maxL));
  float bedding = smoothstep(0.91, 0.98, fy) * hasBelow;
  float strataWave = sin(vWorldPos.y * 2.4 + (vWorldPos.x + vWorldPos.z) * 0.14) * 0.5 + 0.5;
  albedo *= (1.0 - 0.14 * bedding) * (1.0 + uDetailStrength * (strataWave - 0.5) * 0.06);

  // Smooth saturation field (alpha = theta/phi) & luminous phreatic water-table contour
  float sat = mix(s0.a, s1.a, fy);
  float phreaticBand = exp(-pow((sat - 0.90) / 0.055, 2.0)) * smoothstep(0.02, 0.09, vUv.y);
  albedo = mix(albedo, vec3(0.14, 0.36, 0.56), smoothstep(0.82, 0.98, sat) * 0.28);
  albedo = mix(albedo, vec3(0.32, 0.68, 0.88), phreaticBand * 0.42);

  vec3 n = normalize(vNormal);
  vec3 sunDir = normalize(uSunDirection);
  vec3 viewDir = normalize(cameraPosition - vWorldPos);
  float ndotl = max(dot(n, sunDir), 0.0);
  vec3 ambient = mix(uGroundColor, uSkyColor, 0.45) * 0.62;
  vec3 diffuse = uSunColor * ndotl * 0.78;
  float wetSpec = pow(max(dot(n, normalize(sunDir + viewDir)), 0.0), 28.0) * smoothstep(0.7, 1.0, sat) * 0.18;

  vec3 color = albedo * (ambient + diffuse) + uSunColor * wetSpec;
  float fogFactor = smoothstep(uFogRange.x, uFogRange.y, length(cameraPosition - vWorldPos));
  fragColor = vec4(mix(color, uFogColor, fogFactor * 0.85), 1.0);
}
`;

export interface GeologyCurtainMaterialParams {
  readonly curtainTex: THREE.DataTexture;
  readonly layerCount: number;
  readonly detailStrength: number;
  readonly maxSpanM: number;
}

export function createGeologyCurtainMaterial(params: GeologyCurtainMaterialParams): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: CURTAIN_VERTEX_SHADER,
    fragmentShader: CURTAIN_FRAGMENT_SHADER,
    uniforms: {
      uCurtainTex: { value: params.curtainTex },
      uLayerCount: { value: params.layerCount },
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
