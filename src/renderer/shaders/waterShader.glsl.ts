import * as THREE from 'three';
import { WATER_ALPHA_FEATHER_M, WATER_BARRIER_STEP_M, WATER_DRY_THRESHOLD_M } from '../waterMath';

export {
  computeBeerLambertColor,
  computeFresnelReflectance,
  computeWaterFoamFactor,
  computeWaterVertexY,
  WATER_ALPHA_FEATHER_M,
  WATER_BARRIER_STEP_M,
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
uniform sampler2D uDepthMip1Tex;
uniform sampler2D uDepthMip2Tex;
uniform sampler2D uBarrierMaskTex;
uniform vec2 uGridSize;
uniform float uCellSize;
uniform float uVerticalExaggeration;
uniform float uDryThreshold;
uniform float uLodLevel;

out vec2 vUv;
out vec2 vGridCoord;
out vec3 vWorldPos;
out vec3 vNormal;
out float vDepth;
out vec2 vVelocity;
out float vSpeed;
out float vEdge;

float fetchZ(ivec2 c, ivec2 maxC) { return texelFetch(uElevationTex, clamp(c, ivec2(0), maxC), 0).r; }
vec4 fetchFlow(ivec2 c, ivec2 maxC) { return texelFetch(uFlowTex, clamp(c, ivec2(0), maxC), 0); }
int fetchMask(ivec2 c, ivec2 maxC) { return int(round(texelFetch(uBarrierMaskTex, clamp(c, ivec2(0), maxC), 0).r * 255.0)); }

vec2 fetchLodMip(ivec2 cell) {
  if (uLodLevel > 1.5) {
    ivec2 m2Max = textureSize(uDepthMip2Tex, 0) - ivec2(1);
    return texelFetch(uDepthMip2Tex, clamp(cell >> 2, ivec2(0), m2Max), 0).rg;
  }
  ivec2 m1Max = textureSize(uDepthMip1Tex, 0) - ivec2(1);
  return texelFetch(uDepthMip1Tex, clamp(cell >> 1, ivec2(0), m1Max), 0).rg;
}

void main() {
  ivec2 maxC = ivec2(round(uGridSize)) - ivec2(1);
  ivec2 cell = ivec2(round(aGridCoord));
  float z = fetchZ(cell, maxC);
  vec4 flow = fetchFlow(cell, maxC);
  float h = max(0.0, flow.r);
  float etaC = (z + h) * uVerticalExaggeration;
  bool usedMip = false;

  if (uLodLevel > 0.5 && h <= uDryThreshold) {
    vec2 mip = fetchLodMip(cell);
    if (mip.x > uDryThreshold) {
      h = mip.x;
      etaC = min((z + h) * uVerticalExaggeration, mip.y * uVerticalExaggeration);
      usedMip = true;
    }
  }

  int bm = fetchMask(cell, maxC);
  bool bL = (bm & 1) != 0; bool bR = (bm & 2) != 0;
  bool bD = (bm & 4) != 0; bool bU = (bm & 8) != 0;

  ivec2 cL = ivec2(max(cell.x - 1, 0), cell.y);
  ivec2 cR = ivec2(min(cell.x + 1, maxC.x), cell.y);
  ivec2 cD = ivec2(cell.x, max(cell.y - 1, 0));
  ivec2 cU = ivec2(cell.x, min(cell.y + 1, maxC.y));

  float hL = max(0.0, fetchFlow(cL, maxC).r); float etaL = (fetchZ(cL, maxC) + hL) * uVerticalExaggeration;
  float hR = max(0.0, fetchFlow(cR, maxC).r); float etaR = (fetchZ(cR, maxC) + hR) * uVerticalExaggeration;
  float hD = max(0.0, fetchFlow(cD, maxC).r); float etaD = (fetchZ(cD, maxC) + hD) * uVerticalExaggeration;
  float hU = max(0.0, fetchFlow(cU, maxC).r); float etaU = (fetchZ(cU, maxC) + hU) * uVerticalExaggeration;

  float yOut;
  float edgeFlag = 0.0;
  if (h > uDryThreshold) {
    yOut = etaC + mix(0.002, 0.008, smoothstep(uDryThreshold, 0.05, h));
    if (!usedMip) {
      bool dryAdj = (!bL && hL <= uDryThreshold) || (!bR && hR <= uDryThreshold) || (!bD && hD <= uDryThreshold) || (!bU && hU <= uDryThreshold);
      edgeFlag = dryAdj ? 1.0 : 0.0;
    }
  } else {
    float sum = 0.0; float cnt = 0.0;
    if (!bL && hL > uDryThreshold) { sum += etaL; cnt += 1.0; }
    if (!bR && hR > uDryThreshold) { sum += etaR; cnt += 1.0; }
    if (!bD && hD > uDryThreshold) { sum += etaD; cnt += 1.0; }
    if (!bU && hU > uDryThreshold) { sum += etaU; cnt += 1.0; }
    yOut = cnt > 0.0 ? min(z * uVerticalExaggeration - 0.008, sum / cnt) : z * uVerticalExaggeration - 0.05;
    edgeFlag = cnt > 0.0 ? 1.0 : 0.0;
  }

  float eL = (!bL && hL > uDryThreshold) ? etaL : etaC;
  float eR = (!bR && hR > uDryThreshold) ? etaR : etaC;
  float eD = (!bD && hD > uDryThreshold) ? etaD : etaC;
  float eU = (!bU && hU > uDryThreshold) ? etaU : etaC;
  float dEdx = (eR - eL) / (float(max(1, cR.x - cL.x)) * uCellSize);
  float dEdz = (eU - eD) / (float(max(1, cU.y - cD.y)) * uCellSize);

  vec4 worldPos = modelMatrix * vec4(position.x, yOut, position.z, 1.0);
  vUv = uv; vGridCoord = aGridCoord; vWorldPos = worldPos.xyz;
  vNormal = normalize(vec3(-dEdx, 1.0, -dEdz));
  vDepth = h; vVelocity = flow.gb; vSpeed = flow.a; vEdge = edgeFlag;
  gl_Position = projectionMatrix * viewMatrix * worldPos;
}
`;

export const WATER_FRAGMENT_SHADER = /* glsl */ `
precision highp float;

uniform sampler2D uElevationTex;
uniform sampler2D uFlowTex;
uniform sampler2D uChannelMaskTex;
uniform sampler2D uBarrierMaskTex;
uniform vec2 uGridSize;
uniform float uTime;
uniform float uDryThreshold;
uniform float uFeatherDepth;
uniform float uBarrierStepM;
uniform float uReflectionsEnabled;
uniform float uDetailStrength;
uniform vec3 uSunDirection;
uniform vec3 uSunColor;
uniform vec3 uSkyColor;
uniform vec3 uGroundColor;
uniform vec3 uFogColor;
uniform vec2 uFogRange;

in vec2 vUv;
in vec2 vGridCoord;
in vec3 vWorldPos;
in vec3 vNormal;
in float vDepth;
in vec2 vVelocity;
in float vSpeed;
in float vEdge;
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

float checkBarrierFace(ivec2 cA, ivec2 cB, int bitFlag, float fracPos, out bool clip) {
  clip = false;
  int m = int(round(texelFetch(uBarrierMaskTex, cA, 0).r * 255.0));
  if ((m & bitFlag) == 0) return 0.0;
  float hA = texelFetch(uFlowTex, cA, 0).r;
  float hB = texelFetch(uFlowTex, cB, 0).r;
  float etaA = texelFetch(uElevationTex, cA, 0).r + hA;
  float etaB = texelFetch(uElevationTex, cB, 0).r + hB;
  bool mismatch = (hA > uDryThreshold) != (hB > uDryThreshold);
  if (!mismatch && abs(etaA - etaB) <= uBarrierStepM) return 0.0;
  if (abs(fracPos - 0.5) < 0.34) { clip = true; return 0.0; }
  if (fracPos >= 0.82 && hB > uDryThreshold && etaA > etaB + uBarrierStepM) return smoothstep(uBarrierStepM, 0.35, etaA - etaB);
  if (fracPos <= 0.18 && hA > uDryThreshold && etaB > etaA + uBarrierStepM) return smoothstep(uBarrierStepM, 0.35, etaB - etaA);
  return 0.0;
}

float evaluateBarrierStep(vec2 gridCoord, out bool shouldDiscard) {
  shouldDiscard = false;
  ivec2 maxC = ivec2(round(uGridSize)) - ivec2(1);
  vec2 g = clamp(gridCoord, vec2(0.0), vec2(maxC));
  ivec2 c0 = ivec2(floor(g));
  vec2 f = fract(g);
  float foam = 0.0;
  if (c0.x < maxC.x && f.x > 0.01 && f.x < 0.99) {
    int cy = clamp(int(round(g.y)), 0, maxC.y);
    bool cx = false;
    foam = max(foam, checkBarrierFace(ivec2(c0.x, cy), ivec2(c0.x + 1, cy), 2, f.x, cx));
    if (cx) { shouldDiscard = true; return 0.0; }
  }
  if (c0.y < maxC.y && f.y > 0.01 && f.y < 0.99) {
    int cx = clamp(int(round(g.x)), 0, maxC.x);
    bool cyClip = false;
    foam = max(foam, checkBarrierFace(ivec2(cx, c0.y), ivec2(cx, c0.y + 1), 8, f.y, cyClip));
    if (cyClip) { shouldDiscard = true; return 0.0; }
  }
  return foam;
}

void main() {
  if (vDepth <= uDryThreshold) discard;
  bool barrierClip = false;
  float barrierStep = evaluateBarrierStep(vGridCoord, barrierClip);
  if (barrierClip) discard;

  float channelMask = clamp(texture(uChannelMaskTex, vUv).r, 0.0, 1.0);
  vec2 advVel = vVelocity * min(1.0, 6.0 / max(vSpeed, 1e-4));
  vec2 baseCoord = vWorldPos.xz * 0.42;
  float nC = flowNoise(baseCoord, advVel, uTime);
  float nX = flowNoise(baseCoord + vec2(0.18, 0.0), advVel, uTime);
  float nZ = flowNoise(baseCoord + vec2(0.0, 0.18), advVel, uTime);
  float waveAmp = uDetailStrength * (0.045 + 0.085 * clamp(vSpeed, 0.0, 2.0)) * smoothstep(0.002, 0.08, vDepth);
  vec3 n = normalize(vNormal + vec3((nC - nX) * waveAmp * 4.0, 0.0, (nC - nZ) * waveAmp * 4.0));

  vec3 trans = exp(-vec3(1.15, 0.42, 0.24) * vDepth);
  vec3 deepCol = mix(vec3(0.09, 0.25, 0.35), vec3(0.04, 0.19, 0.38), channelMask);
  vec3 shalCol = mix(vec3(0.23, 0.56, 0.60), vec3(0.16, 0.50, 0.66), channelMask);
  vec3 cleanCol = mix(deepCol, shalCol, trans);
  float bankRim = smoothstep(0.16, 0.48, channelMask) * (1.0 - smoothstep(0.52, 0.84, channelMask));
  cleanCol = mix(cleanCol, vec3(0.10, 0.34, 0.48), bankRim * 0.28);

  float turbidity = clamp(vSpeed / 3.0, 0.0, 1.0) * smoothstep(0.03, 0.40, vDepth);
  vec3 bodyCol = mix(cleanCol, vec3(0.33, 0.28, 0.19), turbidity * 0.65);

  float fastFoam = smoothstep(0.45, 2.6, vSpeed);
  float frontFoam = clamp(vEdge, 0.0, 1.0) * smoothstep(0.05, 0.25, vSpeed) * 0.58;
  float barrierFoam = barrierStep * 0.72;
  float foamPat = smoothstep(0.32, 0.76, flowNoise(vWorldPos.xz * 0.85, advVel * 1.15, uTime));
  float foam = clamp((fastFoam * 0.85 + frontFoam) * (0.45 + 0.55 * foamPat) + barrierFoam * (0.65 + 0.35 * foamPat), 0.0, 0.92);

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
  color = mix(color, vec3(0.94, 0.97, 0.99) * (ambient + diffuse * 0.9 + 0.16), foam);

  float edgeNoise = (valueNoise(vWorldPos.xz * 0.9) - 0.5) * min(vDepth * 0.30, 0.0025);
  float feather = smoothstep(uDryThreshold, uFeatherDepth, vDepth + edgeNoise);
  float baseMinAlpha = mix(0.34, 0.48, channelMask);
  float alpha = clamp(mix(baseMinAlpha, 0.95, 1.0 - exp(-3.4 * vDepth)) * feather + (turbidity * 0.12 + foam * 0.38) * feather, 0.0, 0.97);
  if (alpha <= 0.008) discard;
  float fog = smoothstep(uFogRange.x, uFogRange.y, length(cameraPosition - vWorldPos));
  fragColor = vec4(mix(color, uFogColor, fog * 0.85), alpha);
}
`;

export interface WaterMaterialParams {
  readonly elevationTex: THREE.DataTexture;
  readonly flowTex: THREE.DataTexture;
  readonly depthMip1Tex: THREE.DataTexture;
  readonly depthMip2Tex: THREE.DataTexture;
  readonly channelMaskTex: THREE.DataTexture;
  readonly barrierMaskTex: THREE.DataTexture;
  readonly nx: number;
  readonly ny: number;
  readonly dx: number;
  readonly verticalExaggeration: number;
  readonly reflectionsEnabled: boolean;
  readonly detailStrength: number;
  readonly lodLevel?: number;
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
      uDepthMip1Tex: { value: params.depthMip1Tex },
      uDepthMip2Tex: { value: params.depthMip2Tex },
      uChannelMaskTex: { value: params.channelMaskTex },
      uBarrierMaskTex: { value: params.barrierMaskTex },
      uGridSize: { value: new THREE.Vector2(params.nx, params.ny) },
      uCellSize: { value: params.dx },
      uVerticalExaggeration: { value: params.verticalExaggeration },
      uDryThreshold: { value: WATER_DRY_THRESHOLD_M },
      uFeatherDepth: { value: WATER_ALPHA_FEATHER_M },
      uBarrierStepM: { value: WATER_BARRIER_STEP_M },
      uLodLevel: { value: params.lodLevel ?? 0 },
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
