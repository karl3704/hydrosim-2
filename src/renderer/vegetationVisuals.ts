import { type Season } from '../core/state/vegetationSpecs';

/** Local vegetation IDs matching core VEG_TYPES (keeps src/renderer runtime-decoupled from src/core). */
export const RENDER_VEG_IDS = {
  SHRUB: 4,
  DECIDUOUS_FOREST: 5,
  CONIFEROUS_FOREST: 6,
  WETLAND: 7,
} as const;

export type TreeCanopyKind = 'deciduous' | 'coniferous' | 'shrub';

export interface TreeDimensions {
  readonly heightM: number;
  readonly radiusM: number;
  readonly canopyScaleXZ: number;
  readonly canopyScaleY: number;
  readonly hasTrunk: boolean;
}

/** Maps core vegType ID to procedural canopy archetype, or null for non-woody surfaces. */
export function getTreeCanopyKind(vegType: number): TreeCanopyKind | null {
  if (vegType === RENDER_VEG_IDS.DECIDUOUS_FOREST) return 'deciduous';
  if (vegType === RENDER_VEG_IDS.CONIFEROUS_FOREST) return 'coniferous';
  if (vegType === RENDER_VEG_IDS.SHRUB || vegType === RENDER_VEG_IDS.WETLAND) return 'shrub';
  return null;
}

/** Computes realistic procedural tree dimensions driven by vegetation type, root/stand age, and season. */
export function computeTreeDimensions(
  vegType: number,
  ageYears: number,
  season: Season,
  jitter01: number,
): TreeDimensions {
  const safeAge = Number.isFinite(ageYears) && ageYears > 0 ? ageYears : 12;
  const jitter = 0.88 + Math.max(0, Math.min(1, jitter01)) * 0.24;

  if (vegType === RENDER_VEG_IDS.DECIDUOUS_FOREST) {
    const maturity = 1 - Math.exp(-safeAge / 14);
    const heightM = (2.6 + 9.4 * maturity) * jitter;
    const radiusM = heightM * 0.48;
    const winterBare = season === 'winter' ? 0.42 : season === 'spring' ? 0.88 : 1.0;
    return {
      heightM,
      radiusM,
      canopyScaleXZ: radiusM * winterBare,
      canopyScaleY: heightM * winterBare,
      hasTrunk: true,
    };
  }
  if (vegType === RENDER_VEG_IDS.CONIFEROUS_FOREST) {
    const maturity = 1 - Math.exp(-safeAge / 16);
    const heightM = (3.0 + 11.0 * maturity) * jitter;
    const radiusM = heightM * 0.36;
    return { heightM, radiusM, canopyScaleXZ: radiusM, canopyScaleY: heightM, hasTrunk: true };
  }
  const maturity = 1 - Math.exp(-safeAge / 5);
  const baseH = vegType === RENDER_VEG_IDS.WETLAND ? 1.8 : 1.4;
  const maxAdd = vegType === RENDER_VEG_IDS.WETLAND ? 3.2 : 2.2;
  const heightM = (baseH + maxAdd * maturity) * jitter;
  const seasonal = season === 'winter' ? 0.72 : 1.0;
  return {
    heightM: heightM * seasonal,
    radiusM: heightM * 0.65 * seasonal,
    canopyScaleXZ: heightM * 0.65 * seasonal,
    canopyScaleY: heightM * seasonal,
    hasTrunk: false,
  };
}

const SEASONAL_PALETTE: Readonly<Record<TreeCanopyKind, Readonly<Record<Season, readonly [number, number]>>>> = {
  deciduous: {
    spring: [0x65a83c, 0x82c44e],
    summer: [0x2e6f2c, 0x458b37],
    autumn: [0xc46d1e, 0xdba028],
    winter: [0x695d52, 0x7d7165],
  },
  coniferous: {
    spring: [0x1f4f2b, 0x2b6236],
    summer: [0x1a4626, 0x255831],
    autumn: [0x1d4728, 0x275732],
    winter: [0x26483e, 0x355c52],
  },
  shrub: {
    spring: [0x548b35, 0x6ea644],
    summer: [0x3d722c, 0x518838],
    autumn: [0x8b6e2e, 0xa87e32],
    winter: [0x595343, 0x6c6552],
  },
};

function lerpHexColor(a: number, b: number, t: number): number {
  const u = Math.max(0, Math.min(1, t));
  const ar = (a >> 16) & 0xff;
  const ag = (a >> 8) & 0xff;
  const ab = a & 0xff;
  const br = (b >> 16) & 0xff;
  const bg = (b >> 8) & 0xff;
  const bb = b & 0xff;
  const r = Math.round(ar + (br - ar) * u);
  const g = Math.round(ag + (bg - ag) * u);
  const bl = Math.round(ab + (bb - ab) * u);
  return (r << 16) | (g << 8) | bl;
}

/** Deterministic seasonal foliage color hex for a vegetation type & per-instance hash. */
export function computeFoliageColorHex(vegType: number, season: Season, jitter01: number): number {
  const kind = getTreeCanopyKind(vegType) ?? 'shrub';
  const [c0, c1] = SEASONAL_PALETTE[kind][season];
  return lerpHexColor(c0, c1, jitter01);
}

/** Deterministic warm bark color hex for tree trunks. */
export function computeTrunkColorHex(jitter01: number): number {
  return lerpHexColor(0x4a3525, 0x664b36, jitter01);
}
