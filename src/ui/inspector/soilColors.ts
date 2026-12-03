import { SOIL_MATERIAL_IDS, SOIL_MATERIALS } from '../../core/state/soilProfiles';

/** Visual texture family used to draw a soil material in the inspector column. */
export type SoilPatternKind =
  | 'gravel'
  | 'sand'
  | 'loamySand'
  | 'sandyLoam'
  | 'loam'
  | 'silt'
  | 'clayLoam'
  | 'clay'
  | 'peat'
  | 'fracturedRock'
  | 'bedrock'
  | 'asphalt';

const KIND_BY_MATERIAL: Readonly<Record<number, SoilPatternKind>> = {
  [SOIL_MATERIAL_IDS.GRAVEL]: 'gravel',
  [SOIL_MATERIAL_IDS.SAND]: 'sand',
  [SOIL_MATERIAL_IDS.LOAMY_SAND]: 'loamySand',
  [SOIL_MATERIAL_IDS.SANDY_LOAM]: 'sandyLoam',
  [SOIL_MATERIAL_IDS.LOAM]: 'loam',
  [SOIL_MATERIAL_IDS.SILT_LOAM]: 'silt',
  [SOIL_MATERIAL_IDS.CLAY_LOAM]: 'clayLoam',
  [SOIL_MATERIAL_IDS.CLAY]: 'clay',
  [SOIL_MATERIAL_IDS.PEAT]: 'peat',
  [SOIL_MATERIAL_IDS.FRACTURED_ROCK]: 'fracturedRock',
  [SOIL_MATERIAL_IDS.BEDROCK]: 'bedrock',
  [SOIL_MATERIAL_IDS.URBAN_SEALED]: 'asphalt',
};

export function soilPatternKind(materialId: number): SoilPatternKind {
  return KIND_BY_MATERIAL[materialId] ?? 'loam';
}

/** `#rrggbb` base colour straight from `SOIL_MATERIALS[id].colorHex` (falls back to loam). */
export function materialHexString(materialId: number): string {
  const mat = SOIL_MATERIALS[materialId] ?? SOIL_MATERIALS[SOIL_MATERIAL_IDS.LOAM]!;
  return `#${mat.colorHex.toString(16).padStart(6, '0')}`;
}

/**
 * Mixes a `#rrggbb` colour towards white (`amount > 0`) or black (`amount < 0`).
 * Used to derive grain highlights and shadows from each material's single base colour.
 */
export function shadeHex(hex: string, amount: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  const a = Math.max(-1, Math.min(1, amount));
  const target = a >= 0 ? 255 : 0;
  const k = Math.abs(a);
  const ch = (shift: number) => {
    const c = (n >> shift) & 0xff;
    return Math.round(c + (target - c) * k);
  };
  const out = (ch(16) << 16) | (ch(8) << 8) | ch(0);
  return `#${out.toString(16).padStart(6, '0')}`;
}

/** Stable SVG id of the pattern for one material (one inspector instance per page). */
export function soilPatternId(materialId: number): string {
  return `hs-soil-pat-${materialId}`;
}
