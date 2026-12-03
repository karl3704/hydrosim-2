/**
 * GLSL ES 3.0 chunk injected into the terrain fragment shader for:
 * - Soil Moisture 5-step root-zone saturation ramp (#7eb0df .. #123a6b) on warm-paper hillshade
 * - Subsurface groundwater depth-to-table ramp (#0c4a44 .. #7fb3ac) with 0.5 m isolines & < 1 m bedrock hatch
 * - Crisp column / rectangular area selection outline across all 4 map layers
 * All helper functions use pre-initialized variables and single returns for 0 ANGLE/D3D11 X4000 warnings.
 */
export const OVERLAY_LAYER_GLSL_CHUNK = /* glsl */ `
vec3 sampleSoilMoistureRamp(float sat) {
  float s = clamp(sat, 0.0, 1.0);
  vec3 col = vec3(0.494, 0.690, 0.875); // #7eb0df
  if (s >= 0.80) col = vec3(0.071, 0.227, 0.420);      // #123a6b
  else if (s >= 0.60) col = vec3(0.141, 0.341, 0.569); // #245791
  else if (s >= 0.40) col = vec3(0.235, 0.459, 0.702); // #3c75b3
  else if (s >= 0.20) col = vec3(0.361, 0.576, 0.796); // #5c93cb
  return col;
}

vec3 sampleSubsurfaceDepthRamp(float depthM) {
  float t = clamp(depthM / 4.0, 0.0, 1.0);
  vec3 col = vec3(0.047, 0.290, 0.267); // #0c4a44 shallow (< 1 m)
  if (t >= 0.75) col = vec3(0.498, 0.702, 0.675);      // #7fb3ac deep (> 3 m)
  else if (t >= 0.50) col = vec3(0.282, 0.553, 0.522); // #488d85
  else if (t >= 0.25) col = vec3(0.125, 0.396, 0.369); // #20655e
  return col;
}

float sampleOverlayBilinear(sampler2D tex, vec2 gridCoord) {
  ivec2 maxC = ivec2(round(uGridSize)) - ivec2(1);
  vec2 g = clamp(gridCoord, vec2(0.0), vec2(maxC));
  ivec2 c0 = ivec2(floor(g));
  ivec2 c1 = min(c0 + ivec2(1), maxC);
  vec2 f = fract(g);
  float v00 = texelFetch(tex, c0, 0).r;
  float v10 = texelFetch(tex, ivec2(c1.x, c0.y), 0).r;
  float v01 = texelFetch(tex, ivec2(c0.x, c1.y), 0).r;
  float v11 = texelFetch(tex, c1, 0).r;
  float res = v00;
  if (v00 >= 0.0 && v10 >= 0.0 && v01 >= 0.0 && v11 >= 0.0) {
    res = mix(mix(v00, v10, f.x), mix(v01, v11, f.x), f.y);
  }
  return res;
}

vec3 shadeSoilMoistureOverlay(float hillShade, vec2 uv, vec2 gridCoord) {
  float sat = uHasOverlay > 0.5 ? sampleOverlayBilinear(uOverlayTex, gridCoord) : texture(uMoistureTex, uv).r;
  vec3 ramp = sampleSoilMoistureRamp(sat);
  vec3 paper = vec3(0.937, 0.925, 0.902) * hillShade;
  float reliefTone = mix(0.84, 1.04, clamp((hillShade - 0.62) / 0.42, 0.0, 1.0));
  vec3 shaded = mix(paper, ramp * reliefTone, 0.86);
  return shaded;
}

vec3 shadeSubsurfaceOverlay(float hillShade, vec2 gridCoord, vec3 worldPos) {
  vec3 paper = vec3(0.937, 0.925, 0.902) * hillShade;
  vec3 outCol = paper;
  float reliefTone = mix(0.86, 1.04, clamp((hillShade - 0.62) / 0.42, 0.0, 1.0));
  if (uHasOverlay > 0.5) {
    float depthM = sampleOverlayBilinear(uOverlayTex, gridCoord);
    if (depthM >= 0.0) {
      vec3 gwCol = sampleSubsurfaceDepthRamp(depthM) * reliefTone;
      outCol = mix(paper, gwCol, 0.88);
      // Smooth 0.5 m groundwater depth contour isolines
      float scaled = depthM * 2.0;
      float fw = max(fwidth(scaled), 0.02);
      float distLine = abs(fract(scaled + 0.5) - 0.5);
      float iso = 1.0 - smoothstep(0.0, fw * 1.4, distLine);
      outCol = mix(outCol, vec3(0.95, 0.98, 0.97), iso * 0.44);
    }
  }
  if (uHasBedrock > 0.5) {
    float bedrockM = sampleOverlayBilinear(uBedrockTex, gridCoord);
    if (bedrockM >= 0.0 && bedrockM < 1.0) {
      float stripe = fract((worldPos.x + worldPos.z) * 0.28);
      float hatch = smoothstep(0.0, 0.08, stripe) * (1.0 - smoothstep(0.20, 0.28, stripe));
      outCol = mix(outCol, vec3(0.28, 0.31, 0.35), hatch * 0.55);
    }
  }
  return outCol;
}

vec3 applySelectionRectHighlight(vec3 color, vec2 gridCoord) {
  vec3 res = color;
  if (uHasSelection > 0.5) {
    vec2 lo = uSelectionRect.xy - vec2(0.5);
    vec2 hi = uSelectionRect.zw + vec2(0.5);
    vec2 dLo = gridCoord - lo;
    vec2 dHi = hi - gridCoord;
    float signedIn = min(min(dLo.x, dLo.y), min(dHi.x, dHi.y));
    if (signedIn >= -0.35) {
      float inside = step(0.0, signedIn);
      float borderOuter = 1.0 - smoothstep(0.0, 0.32, abs(signedIn));
      float borderInner = step(0.0, signedIn) * (1.0 - smoothstep(0.14, 0.42, signedIn));
      res = mix(res, vec3(0.98, 0.78, 0.24), inside * 0.14);
      res = mix(res, vec3(0.11, 0.18, 0.24), borderOuter * 0.85);
      res = mix(res, vec3(0.99, 0.84, 0.28), borderInner * 0.95);
    }
  }
  return res;
}
`;
