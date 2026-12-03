import * as THREE from 'three';
import { WATER_DRY_THRESHOLD_M } from '../waterMath';

export {
  computeBeerLambertColor,
  computeFresnelReflectance,
  computeWaterFoamFactor,
  computeWaterVertexY,
  WATER_ALPHA_FEATHER_M,
  WATER_DRY_THRESHOLD_M,
  WATER_FOAM_SPEED_MAX,
  WATER_FOAM_SPEED_MIN,
  WATER_FRESNEL_F0,
  type WaterOpticalSample,
} from '../waterMath';

export const WATER_VERTEX_SHADER = /* glsl */ `
in vec2 aGridCoord;

uniform sampler2D uElevationTex;
uniform sampler2D uFlowTex;
uniform vec2 uGridSize;
uniform float uCellSize;
uniform float uVerticalExaggeration;
uniform float uDryThreshold;

out vec3 vWorldPos;
out vec3 vNormal;
out float vDepth;
out vec2 vVelocity;
out float vSpeed;

float fetchZ(ivec2 c, ivec2 maxC) {
  return texelFetch(uElevationTex, clamp(c, ivec2(0), maxC), 0).r;
}

vec4 fetchFlow(ivec2 c, ivec2 maxC) {
  return texelFetch(uFlowTex, clamp(c, ivec2(0), maxC), 0);
}

void main() {
  ivec2 maxC = ivec2(round(uGridSize)) - ivec2(1);
  ivec2 cell = ivec2(round(aGridCoord));
  float z = fetchZ(cell, maxC);
  vec4 flow = fetchFlow(cell, maxC);
  float h = max(0.0, flow.r);

  ivec2 cL = ivec2(max(cell.x - 1, 0), cell.y);
  ivec2 cR = ivec2(min(cell.x + 1, maxC.x), cell.y);
  ivec2 cD = ivec2(cell.x, max(cell.y - 1, 0));
  ivec2 cU = ivec2(cell.x, min(cell.y + 1, maxC.y));

  float hL = max(0.0, fetchFlow(cL, maxC).r); float zL = fetchZ(cL, maxC);
  float hR = max(0.0, fetchFlow(cR, maxC).r); float zR = fetchZ(cR, maxC);
  float hD = max(0.0, fetchFlow(cD, maxC).r); float zD = fetchZ(cD, maxC);
  float hU = max(0.0, fetchFlow(cU, maxC).r); float zU = fetchZ(cU, maxC);

  float etaL = (zL + hL) * uVerticalExaggeration;
  float etaR = (zR + hR) * uVerticalExaggeration;
  float etaD = (zD + hD) * uVerticalExaggeration;
  float etaU = (zU + hU) * uVerticalExaggeration;
  float etaC = (z + h) * uVerticalExaggeration;

  float yOut;
  if (h > uDryThreshold) {
    yOut = etaC + mix(0.002, 0.008, smoothstep(uDryThreshold, 0.05, h));
  } else {
    float sum = 0.0; float cnt = 0.0;
    if (hL > uDryThreshold) { sum += etaL; cnt += 1.0; }
    if (hR > uDryThreshold) { sum += etaR; cnt += 1.0; }
    if (hD > uDryThreshold) { sum += etaD; cnt += 1.0; }
    if (hU > uDryThreshold) { sum += etaU; cnt += 1.0; }
    yOut = cnt > 0.0 ? min(z * uVerticalExaggeration - 0.008, sum / cnt) : z * uVerticalExaggeration - 0.05;
  }

  float eL = hL > uDryThreshold ? etaL : etaC;
  float eR = hR > uDryThreshold ? etaR : etaC;
  float eD = hD > uDryThreshold ? etaD : etaC;
  float eU = hU > uDryThreshold ? etaU : etaC;
  float dEdx = (eR - eL) / (float(max(1, cR.x - cL.x)) * uCellSize);
  float dEdz = (eU - eD) / (float(max(1, cU.y - cD.y)) * uCellSize);

  vec4 worldPos = modelMatrix * vec4(position.x, yOut, position.z, 1.0);
  vWorldPos = worldPos.xyz;
  vNormal = normalize(vec3(-dEdx, 1.0, -dEdz));
  vDepth = h;
  vVelocity = flow.gb;
  vSpeed = flow.a;
  gl_Position = projectionMatrix * viewMatrix * worldPos;
}
`;

export const WATER_FRAGMENT_SHADER = /* glsl */ `
precision highp float;

uniform float uTime;
uniform float uDryThreshold;
uniform float uReflectionsEnabled;
uniform float uDetailStrength;
uniform vec3 uSunDirection;
uniform vec3 uSunColor;
uniform vec3 uSkyColor;
uniform vec3 uGroundColor;
uniform vec3 uFogColor;
uniform vec2 uFogRange;

in vec3 vWorldPos;
in vec3 vNormal;
in float vDepth;
in vec2 vVelocity;
in float vSpeed;
out vec4 fragColor;

float hash21(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float valueNoise(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float flowNoise(vec2 xz, vec2 vel, float t) {
  float p0 = fract(t * 0.35);
  float p1 = fract(t * 0.35 + 0.5);
  float blend = abs(2.0 * p0 - 1.0);
  vec2 uv0 = xz - vel * (p0 * 1.6);
  vec2 uv1 = xz - vel * (p1 * 1.6);
  float n0 = valueNoise(uv0) * 0.65 + valueNoise(uv0 * 2.17 + vec2(7.3, 11.1)) * 0.35;
  float n1 = valueNoise(uv1) * 0.65 + valueNoise(uv1 * 2.17 + vec2(7.3, 11.1)) * 0.35;
  return mix(n0, n1, blend);
}

void main() {
  if (vDepth <= uDryThreshold) discard;

  vec2 advVel = vVelocity * min(1.0, 6.0 / max(vSpeed, 1e-4));
  vec2 baseCoord = vWorldPos.xz * 0.42;
  float nC = flowNoise(baseCoord, advVel, uTime);
  float nX = flowNoise(baseCoord + vec2(0.18, 0.0), advVel, uTime);
  float nZ = flowNoise(baseCoord + vec2(0.0, 0.18), advVel, uTime);
  float waveAmp = uDetailStrength * (0.045 + 0.085 * clamp(vSpeed, 0.0, 2.0)) * smoothstep(0.005, 0.12, vDepth);
  vec3 n = normalize(vNormal + vec3((nC - nX) * waveAmp * 4.0, 0.0, (nC - nZ) * waveAmp * 4.0));

  vec3 trans = exp(-vec3(1.15, 0.42, 0.24) * vDepth);
  vec3 cleanCol = mix(vec3(0.05, 0.20, 0.36), vec3(0.24, 0.62, 0.66), trans);
  float turbidity = clamp(vSpeed / 3.0, 0.0, 1.0) * smoothstep(0.04, 0.45, vDepth);
  vec3 bodyCol = mix(cleanCol, vec3(0.32, 0.28, 0.19), turbidity * 0.68);

  float fastFoam = smoothstep(0.45, 2.6, vSpeed);
  float shoreFoam = (1.0 - smoothstep(0.01, 0.09, vDepth)) * smoothstep(0.08, 0.45, vSpeed) * 0.65;
  float foamPat = smoothstep(0.34, 0.78, flowNoise(vWorldPos.xz * 0.85, advVel * 1.15, uTime));
  float foam = clamp((fastFoam * 0.85 + shoreFoam) * (0.45 + 0.55 * foamPat), 0.0, 0.92);

  vec3 sunDir = normalize(uSunDirection);
  vec3 viewDir = normalize(cameraPosition - vWorldPos);
  float ndotl = max(dot(n, sunDir), 0.0);
  vec3 ambient = mix(uGroundColor, uSkyColor, clamp(n.y * 0.5 + 0.5, 0.0, 1.0)) * 0.55;
  vec3 diffuse = uSunColor * ndotl * 0.82;
  vec3 litBody = bodyCol * (ambient + diffuse);

  float fresnel = (0.02 + 0.98 * pow(1.0 - clamp(dot(n, viewDir), 0.0, 1.0), 5.0)) * uReflectionsEnabled;
  vec3 reflDir = reflect(-viewDir, n);
  vec3 skyRefl = mix(uFogColor, uSkyColor * 1.12, clamp(reflDir.y * 1.4, 0.0, 1.0));
  vec3 halfVec = normalize(sunDir + viewDir);
  float spec = pow(max(dot(n, halfVec), 0.0), mix(96.0, 210.0, uReflectionsEnabled)) * mix(0.32, 0.85, uReflectionsEnabled);

  vec3 color = mix(litBody, skyRefl, fresnel * 0.72) + uSunColor * spec;
  color = mix(color, vec3(0.93, 0.96, 0.98) * (ambient + diffuse * 0.9 + 0.15), foam);

  // Depth-proportional shoreline feathering: softens riverbanks without erasing thin overland runoff (2-50 mm)
  float edgeNoise = (valueNoise(vWorldPos.xz * 0.9) - 0.5) * min(vDepth * 0.35, 0.005);
  float feather = smoothstep(uDryThreshold, 0.005, vDepth + edgeNoise);
  float alpha = clamp(mix(0.32, 0.94, 1.0 - exp(-3.4 * vDepth)) * feather + (turbidity * 0.12 + foam * 0.42) * feather, 0.0, 0.97);
  if (alpha <= 0.008) discard;
  float fog = smoothstep(uFogRange.x, uFogRange.y, length(cameraPosition - vWorldPos));
  fragColor = vec4(mix(color, uFogColor, fog * 0.85), alpha);
}
`;

export interface WaterMaterialParams {
  readonly elevationTex: THREE.DataTexture;
  readonly flowTex: THREE.DataTexture;
  readonly nx: number;
  readonly ny: number;
  readonly dx: number;
  readonly verticalExaggeration: number;
  readonly reflectionsEnabled: boolean;
  readonly detailStrength: number;
}

export function createWaterShaderMaterial(params: WaterMaterialParams): THREE.ShaderMaterial {
  const maxSpan = Math.max(params.nx, params.ny) * params.dx;
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: WATER_VERTEX_SHADER,
    fragmentShader: WATER_FRAGMENT_SHADER,
    transparent: true, depthWrite: false, depthTest: true,
    polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
    uniforms: {
      uElevationTex: { value: params.elevationTex },
      uFlowTex: { value: params.flowTex },
      uGridSize: { value: new THREE.Vector2(params.nx, params.ny) },
      uCellSize: { value: params.dx },
      uVerticalExaggeration: { value: params.verticalExaggeration },
      uDryThreshold: { value: WATER_DRY_THRESHOLD_M },
      uTime: { value: 0 },
      uReflectionsEnabled: { value: params.reflectionsEnabled ? 1.0 : 0.0 },
      uDetailStrength: { value: params.detailStrength },
      uSunDirection: { value: new THREE.Vector3(0.55, 0.72, 0.42).normalize() },
      uSunColor: { value: new THREE.Color(0xfff6e5) },
      uSkyColor: { value: new THREE.Color(0xaecae6) },
      uGroundColor: { value: new THREE.Color(0x4b463c) },
      uFogColor: { value: new THREE.Color(0xcfe0ee) },
      uFogRange: { value: new THREE.Vector2(maxSpan * 1.15, maxSpan * 4.0) },
    },
  });
}
