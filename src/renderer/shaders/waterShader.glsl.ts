import * as THREE from 'three';
import { mapLayerModeToUniform, type MapLayerMode } from '../mapLayers';
import { type QualityPresetId } from '../rendererContracts';
import { WATER_ALPHA_FEATHER_M, WATER_BARRIER_STEP_M, WATER_DRY_THRESHOLD_M } from '../waterMath';
import { buildWaterDetailChunk, WATER_SUBSTRATE_AND_LAYERS_GLSL } from './waterDetailChunk.glsl';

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
  vec2 res = vec2(0.0);
  if (uLodLevel > 1.5) {
    ivec2 m2Max = textureSize(uDepthMip2Tex, 0) - ivec2(1);
    res = texelFetch(uDepthMip2Tex, clamp(cell >> 2, ivec2(0), m2Max), 0).rg;
  } else {
    ivec2 m1Max = textureSize(uDepthMip1Tex, 0) - ivec2(1);
    res = texelFetch(uDepthMip1Tex, clamp(cell >> 1, ivec2(0), m1Max), 0).rg;
  }
  return res;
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

/** Builds the quality-tiered GLSL ES 3.0 water fragment shader (0 hash21 calls on all tiers). */
export function buildWaterFragmentShader(quality: QualityPresetId = 'balanced'): string {
  const detailChunk = buildWaterDetailChunk(quality);
  return /* glsl */ `
precision highp float;

uniform sampler2D uElevationTex;
uniform sampler2D uFlowTex;
uniform sampler2D uChannelMaskTex;
uniform sampler2D uBarrierMaskTex;
uniform sampler2D uNoiseTex;
uniform sampler2D uSedimentPaletteTex;
uniform sampler2D uTopSoilTex;
uniform sampler2D uLanduseTex;
uniform vec2 uGridSize;
uniform float uCellSize;
uniform float uTime;
uniform float uDryThreshold;
uniform float uFeatherDepth;
uniform float uBarrierStepM;
uniform float uReflectionsEnabled;
uniform float uDetailStrength;
uniform float uMapLayerMode;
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

${detailChunk}
${WATER_SUBSTRATE_AND_LAYERS_GLSL}

float checkBarrierFace(ivec2 cA, ivec2 cB, int bitFlag, float fracPos, out bool clip) {
  clip = false;
  float res = 0.0;
  int m = int(round(texelFetch(uBarrierMaskTex, cA, 0).r * 255.0));
  if ((m & bitFlag) != 0) {
    float hA = texelFetch(uFlowTex, cA, 0).r;
    float hB = texelFetch(uFlowTex, cB, 0).r;
    float etaA = texelFetch(uElevationTex, cA, 0).r + hA;
    float etaB = texelFetch(uElevationTex, cB, 0).r + hB;
    bool mismatch = (hA > uDryThreshold) != (hB > uDryThreshold);
    if (mismatch || abs(etaA - etaB) > uBarrierStepM) {
      if (abs(fracPos - 0.5) < 0.34) {
        clip = true;
      } else if (fracPos >= 0.82 && hB > uDryThreshold && etaA > etaB + uBarrierStepM) {
        res = smoothstep(uBarrierStepM, 0.35, etaA - etaB);
      } else if (fracPos <= 0.18 && hA > uDryThreshold && etaB > etaA + uBarrierStepM) {
        res = smoothstep(uBarrierStepM, 0.35, etaB - etaA);
      }
    }
  }
  return res;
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
    if (cx) shouldDiscard = true;
  }
  if (!shouldDiscard && c0.y < maxC.y && f.y > 0.01 && f.y < 0.99) {
    int cx = clamp(int(round(g.x)), 0, maxC.x);
    bool cyClip = false;
    foam = max(foam, checkBarrierFace(ivec2(cx, c0.y), ivec2(cx, c0.y + 1), 8, f.y, cyClip));
    if (cyClip) shouldDiscard = true;
  }
  return shouldDiscard ? 0.0 : foam;
}

void main() {
  if (vDepth <= uDryThreshold) discard;
  bool barrierClip = false;
  float barrierStep = evaluateBarrierStep(vGridCoord, barrierClip);
  if (barrierClip) discard;

  float channelMask = clamp(texture(uChannelMaskTex, vUv).r, 0.0, 1.0);
  WaterDetailSample detail = sampleWaterDetail(vWorldPos.xz, vVelocity, vSpeed, vDepth, uTime);

  if (uMapLayerMode > 0.5) {
    vec4 wCol = uMapLayerMode > 1.5
      ? shadeOverlayWaterOutline(vDepth, channelMask, vEdge)
      : shadeWaterwaysLayer(vWorldPos, vDepth, vSpeed, channelMask, detail.streak, detail.edgeJitter);
    if (wCol.a <= 0.008) discard;
    float fogW = smoothstep(uFogRange.x, uFogRange.y, length(cameraPosition - vWorldPos));
    fragColor = vec4(mix(wCol.rgb, uFogColor, fogW * 0.45), wCol.a);
    return;
  }

  vec3 n = normalize(vNormal + vec3(detail.normalOffset.x, 0.0, detail.normalOffset.y));
  vec3 trans = exp(-vec3(1.15, 0.42, 0.24) * vDepth);
  vec3 deepCol = mix(vec3(0.09, 0.25, 0.35), vec3(0.04, 0.19, 0.38), channelMask);
  vec3 shalCol = mix(vec3(0.23, 0.56, 0.60), vec3(0.16, 0.50, 0.66), channelMask);
  vec3 cleanCol = mix(deepCol, shalCol, trans);
  float bankRim = smoothstep(0.16, 0.48, channelMask) * (1.0 - smoothstep(0.52, 0.84, channelMask));
  cleanCol = mix(cleanCol, vec3(0.10, 0.34, 0.48), bankRim * 0.28);

  vec4 subTurb = sampleUpstreamSubstrateTurbidity(vUv, vVelocity, vSpeed, vDepth);
  float shallowChAtten = mix(1.0, mix(0.45, 1.0, smoothstep(0.01, 0.06, vDepth)), channelMask);
  float turbidity = subTurb.a * shallowChAtten;
  vec3 bodyCol = mix(cleanCol, subTurb.rgb, turbidity * 0.78);
  bodyCol = mix(bodyCol, bodyCol * 1.18 + vec3(0.06, 0.09, 0.11), detail.streak * 0.42);

  float superCrit = smoothstep(1.0, 1.85, detail.froude) * smoothstep(0.015, 0.08, vDepth) * smoothstep(0.45, 1.1, vSpeed);
  float rapidFoam = smoothstep(0.95, 2.6, vSpeed) * smoothstep(0.02, 0.10, vDepth) * 0.55;
  float frontFoam = clamp(vEdge, 0.0, 1.0) * smoothstep(0.05, 0.25, vSpeed) * 0.68;
  float barrierFoam = barrierStep * 0.78;
  float foam = clamp(
    max(superCrit * 0.78, rapidFoam) * (0.28 + 0.72 * detail.foamMask) +
    (frontFoam + barrierFoam) * (0.60 + 0.40 * detail.foamMask),
    0.0, 0.92
  );

  vec3 sunDir = normalize(uSunDirection);
  vec3 viewDir = normalize(cameraPosition - vWorldPos);
  float ndotl = max(dot(n, sunDir), 0.0);
  vec3 ambient = mix(uGroundColor, uSkyColor, clamp(n.y * 0.5 + 0.5, 0.0, 1.0)) * 0.55;
  vec3 diffuse = uSunColor * ndotl * 0.82;
  vec3 litBody = bodyCol * (ambient + diffuse);

  vec3 color = applyWaterSurfaceReflections(litBody, n, viewDir, sunDir);
  color = mix(color, vec3(0.95, 0.97, 0.99) * (ambient + diffuse * 0.9 + 0.16), foam);

  float localLu = round(texture(uLanduseTex, vUv).r * 255.0);
  float isUrbanSheet = (1.0 - channelMask) * step(0.5, localLu) * step(localLu, 1.5);
  float edgeNoise = detail.edgeJitter * min(vDepth * 0.30, 0.0025);
  float featherEnd = mix(uFeatherDepth, 0.010, isUrbanSheet);
  float feather = smoothstep(uDryThreshold, featherEnd, vDepth + edgeNoise);
  float baseMinAlpha = mix(0.34, 0.48, channelMask) * (1.0 - 0.65 * isUrbanSheet);
  float alpha = clamp(mix(baseMinAlpha, 0.95, 1.0 - exp(-3.4 * vDepth)) * feather + (turbidity * 0.14 + foam * 0.38) * feather, 0.0, 0.97);
  if (alpha <= 0.008) discard;
  float fog = smoothstep(uFogRange.x, uFogRange.y, length(cameraPosition - vWorldPos));
  fragColor = vec4(mix(color, uFogColor, fog * 0.85), alpha);
}
`;
}

export const WATER_FRAGMENT_SHADER = buildWaterFragmentShader('balanced');

export interface WaterMaterialParams {
  readonly elevationTex: THREE.DataTexture;
  readonly flowTex: THREE.DataTexture;
  readonly depthMip1Tex: THREE.DataTexture;
  readonly depthMip2Tex: THREE.DataTexture;
  readonly channelMaskTex: THREE.DataTexture;
  readonly barrierMaskTex: THREE.DataTexture;
  readonly noiseTex: THREE.DataTexture;
  readonly sedimentPaletteTex: THREE.DataTexture;
  readonly topSoilTex: THREE.DataTexture;
  readonly landuseTex: THREE.DataTexture;
  readonly nx: number;
  readonly ny: number;
  readonly dx: number;
  readonly verticalExaggeration: number;
  readonly qualityPreset: QualityPresetId;
  readonly reflectionsEnabled: boolean;
  readonly detailStrength: number;
  readonly mapLayerMode?: MapLayerMode;
  readonly lodLevel?: number;
}

export function createWaterShaderMaterial(params: WaterMaterialParams): THREE.ShaderMaterial {
  const maxSpan = Math.max(params.nx, params.ny) * params.dx;
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: WATER_VERTEX_SHADER,
    fragmentShader: buildWaterFragmentShader(params.qualityPreset),
    transparent: true, depthWrite: false, depthTest: true,
    polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
    uniforms: {
      uElevationTex: { value: params.elevationTex },
      uFlowTex: { value: params.flowTex },
      uDepthMip1Tex: { value: params.depthMip1Tex },
      uDepthMip2Tex: { value: params.depthMip2Tex },
      uChannelMaskTex: { value: params.channelMaskTex },
      uBarrierMaskTex: { value: params.barrierMaskTex },
      uNoiseTex: { value: params.noiseTex },
      uSedimentPaletteTex: { value: params.sedimentPaletteTex },
      uTopSoilTex: { value: params.topSoilTex },
      uLanduseTex: { value: params.landuseTex },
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
      uMapLayerMode: { value: mapLayerModeToUniform(params.mapLayerMode ?? 'realistic') },
      uSunDirection: { value: new THREE.Vector3(0.55, 0.72, 0.42).normalize() },
      uSunColor: { value: new THREE.Color(0xfff6e5) },
      uSkyColor: { value: new THREE.Color(0xaecae6) },
      uGroundColor: { value: new THREE.Color(0x4b463c) },
      uFogColor: { value: new THREE.Color(0xcfe0ee) },
      uFogRange: { value: new THREE.Vector2(maxSpan * 1.15, maxSpan * 4.0) },
    },
  });
}
