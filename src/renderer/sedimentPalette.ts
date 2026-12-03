import * as THREE from 'three';

/** Dry depth threshold matching physics h_eps = 1e-4 m (declared locally to avoid circular import). */
const TURBIDITY_DRY_THRESHOLD_M = 1e-4;

/** Width of the 16x1 RGBA substrate turbidity lookup texture (indices 0..11 match SoilMaterialId). */
export const SEDIMENT_PALETTE_SIZE = 16;

export interface SedimentPaletteEntry {
  readonly id: number;
  readonly code: string;
  /** Visual turbidity tint in [0..1] RGB (purely visual — no sediment transport physics). */
  readonly rgb: readonly [number, number, number];
  /** Base erodibility / turbidity strength in [0..1] (stored in alpha channel of the 16x1 LUT). */
  readonly strength: number;
}

/**
 * 16x1 substrate turbidity palette indexed by layer-0 SoilMaterialId (0..11 + 4 fallback slots).
 * - Clay / Silt / Loam: warm ochre-brown (hue 28-35 deg), high strength
 * - Sand: warm beige-yellow (hue ~43 deg), medium strength
 * - Gravel / Fractured Rock / Bedrock: clear blue-green, strength <= 0.10 (effective <= 0.15)
 * - Peat: dark humic tea tint (HSL L < 0.30), medium strength
 * - Urban Sealed: cool neutral grey, minimal turbidity
 */
export const SEDIMENT_PALETTE_ENTRIES: readonly SedimentPaletteEntry[] = Object.freeze([
  { id: 0, code: 'gravel', rgb: [0.20, 0.48, 0.50], strength: 0.09 },
  { id: 1, code: 'sand', rgb: [0.78, 0.67, 0.40], strength: 0.50 },
  { id: 2, code: 'loamy_sand', rgb: [0.71, 0.57, 0.32], strength: 0.62 },
  { id: 3, code: 'sandy_loam', rgb: [0.65, 0.49, 0.26], strength: 0.74 },
  { id: 4, code: 'loam', rgb: [0.58, 0.42, 0.22], strength: 0.86 },
  { id: 5, code: 'silt_loam', rgb: [0.61, 0.45, 0.24], strength: 0.90 },
  { id: 6, code: 'clay_loam', rgb: [0.56, 0.38, 0.20], strength: 0.93 },
  { id: 7, code: 'clay', rgb: [0.52, 0.34, 0.18], strength: 0.96 },
  { id: 8, code: 'peat', rgb: [0.25, 0.17, 0.10], strength: 0.62 },
  { id: 9, code: 'fractured_rock', rgb: [0.18, 0.46, 0.50], strength: 0.10 },
  { id: 10, code: 'bedrock', rgb: [0.15, 0.43, 0.49], strength: 0.07 },
  { id: 11, code: 'urban_sealed', rgb: [0.42, 0.43, 0.44], strength: 0.10 },
  { id: 12, code: 'fallback_12', rgb: [0.58, 0.42, 0.22], strength: 0.50 },
  { id: 13, code: 'fallback_13', rgb: [0.58, 0.42, 0.22], strength: 0.50 },
  { id: 14, code: 'fallback_14', rgb: [0.58, 0.42, 0.22], strength: 0.50 },
  { id: 15, code: 'fallback_15', rgb: [0.58, 0.42, 0.22], strength: 0.50 },
]);

/**
 * Landuse erodibility multiplier indexed by VEG_TYPES (0..7):
 * cropland (1.20) > bare (0.85) > wetland (0.80) > grass (0.78) > shrub (0.62) > forest (0.45/0.42) > urban (0.25).
 */
export const LANDUSE_TURBIDITY_FACTORS: readonly number[] = Object.freeze([
  0.85, // 0: bare
  0.25, // 1: urban
  0.78, // 2: grass
  1.20, // 3: cropland
  0.62, // 4: shrub
  0.45, // 5: deciduous forest
  0.42, // 6: coniferous forest
  0.80, // 7: wetland
]);

export interface SubstrateTurbiditySample {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  /** Effective visual turbidity mix factor in [0..1]. */
  readonly turbidity: number;
}

function clamp01(v: number): number { return v < 0 ? 0 : v > 1 ? 1 : v; }

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

/** Packs the 16x1 RGBA8 lookup bytes ([R, G, B, strength] * 255). */
export function buildSedimentPaletteRgba(): Uint8Array {
  const out = new Uint8Array(SEDIMENT_PALETTE_SIZE * 4);
  for (let i = 0; i < SEDIMENT_PALETTE_SIZE; i++) {
    const entry = SEDIMENT_PALETTE_ENTRIES[i]!;
    const off = i * 4;
    out[off] = Math.round(clamp01(entry.rgb[0]) * 255);
    out[off + 1] = Math.round(clamp01(entry.rgb[1]) * 255);
    out[off + 2] = Math.round(clamp01(entry.rgb[2]) * 255);
    out[off + 3] = Math.round(clamp01(entry.strength) * 255);
  }
  return out;
}

/** Creates the 16x1 RGBA8 Nearest-filtered DataTexture for shader LUT lookups. */
export function createSedimentPaletteTexture(): THREE.DataTexture {
  const data = buildSedimentPaletteRgba();
  const tex = new THREE.DataTexture(data, SEDIMENT_PALETTE_SIZE, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.flipY = false;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

/**
 * CPU mirror of the water shader's visual substrate turbidity model (monotonic in speed).
 * Purely visual — does not modify hydrology or simulate physical sediment transport.
 */
export function computeSubstrateTurbidity(
  materialId: number,
  landuseId: number,
  speedMs: number,
  depthM: number,
): SubstrateTurbiditySample {
  const matIdx = Math.max(0, Math.min(SEDIMENT_PALETTE_SIZE - 1, Math.round(materialId)));
  const luIdx = Math.max(0, Math.min(LANDUSE_TURBIDITY_FACTORS.length - 1, Math.round(landuseId)));
  const entry = SEDIMENT_PALETTE_ENTRIES[matIdx]!;
  const [r, g, b] = entry.rgb;
  if (!Number.isFinite(depthM) || depthM <= TURBIDITY_DRY_THRESHOLD_M) {
    return { r, g, b, turbidity: 0 };
  }
  const speed = Number.isFinite(speedMs) && speedMs > 0 ? speedMs : 0;
  const luFactor = LANDUSE_TURBIDITY_FACTORS[luIdx]!;
  const erodibility = clamp01(entry.strength * luFactor);
  const speedDrive = 1 - Math.exp(-1.2 * speed);
  const isPeat = matIdx === 8;
  const speedWeight = isPeat ? 0.38 + 0.62 * speedDrive : 0.12 + 0.88 * speedDrive;
  const depthWeight = smoothstep(0.003, 0.05, depthM);
  return {
    r,
    g,
    b,
    turbidity: clamp01(erodibility * speedWeight * depthWeight),
  };
}

/** Converts normalized [0..1] RGB to HSL: H in [0..360), S in [0..1], L in [0..1]. */
export function rgbToHsl(r: number, g: number, b: number): { readonly h: number; readonly s: number; readonly l: number } {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) * 0.5;
  const d = max - min;
  if (d < 1e-6) return { h: 0, s: 0, l };
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
  else if (max === g) h = ((b - r) / d + 2) * 60;
  else h = ((r - g) / d + 4) * 60;
  return { h, s, l };
}
