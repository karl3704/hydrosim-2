import { layerIndex, type SimStateArena } from './arena';

export const SOIL_MATERIAL_IDS = {
  GRAVEL: 0,
  SAND: 1,
  LOAMY_SAND: 2,
  SANDY_LOAM: 3,
  LOAM: 4,
  SILT_LOAM: 5,
  CLAY_LOAM: 6,
  CLAY: 7,
  PEAT: 8,
  FRACTURED_ROCK: 9,
  BEDROCK: 10,
  URBAN_SEALED: 11,
} as const;

export type SoilMaterialId = (typeof SOIL_MATERIAL_IDS)[keyof typeof SOIL_MATERIAL_IDS];

export type SoilMaterialCode =
  | 'gravel'
  | 'sand'
  | 'loamy_sand'
  | 'sandy_loam'
  | 'loam'
  | 'silt_loam'
  | 'clay_loam'
  | 'clay'
  | 'peat'
  | 'fractured_rock'
  | 'bedrock'
  | 'urban_sealed';

/** Green-Ampt & Brooks-Corey hydraulic parameters (Rawls, Brakensiek & Miller 1983). */
export interface SoilMaterialSpec {
  readonly id: SoilMaterialId;
  readonly code: SoilMaterialCode;
  readonly nameKey: string;
  readonly porosity: number;
  readonly residualTheta: number;
  readonly wiltingPoint: number;
  readonly fieldCapacity: number;
  readonly ks: number;
  readonly suctionHeadM: number;
  readonly brooksCoreyLambda: number;
  readonly colorHex: number;
}

export interface SoilLayerTemplate {
  readonly materialId: SoilMaterialId;
  readonly thicknessM: number;
  /** Optional effective saturation Se in [0, 1] between residualTheta and porosity. */
  readonly initialSaturation?: number;
  readonly porosity?: number;
  readonly ks?: number;
}

export interface SoilColumnProfile {
  readonly id: string;
  readonly layers: readonly SoilLayerTemplate[];
}

export const SOIL_MATERIALS: readonly SoilMaterialSpec[] = Object.freeze([
  { id: 0, code: 'gravel', nameKey: 'soil.gravel', porosity: 0.42, residualTheta: 0.01, wiltingPoint: 0.02, fieldCapacity: 0.08, ks: 1.0e-3, suctionHeadM: 0.015, brooksCoreyLambda: 1.2, colorHex: 0x9e9a8e },
  { id: 1, code: 'sand', nameKey: 'soil.sand', porosity: 0.437, residualTheta: 0.02, wiltingPoint: 0.033, fieldCapacity: 0.091, ks: 3.27e-5, suctionHeadM: 0.0495, brooksCoreyLambda: 0.694, colorHex: 0xd9c289 },
  { id: 2, code: 'loamy_sand', nameKey: 'soil.loamy_sand', porosity: 0.437, residualTheta: 0.035, wiltingPoint: 0.055, fieldCapacity: 0.125, ks: 8.31e-6, suctionHeadM: 0.0613, brooksCoreyLambda: 0.553, colorHex: 0xc9ae74 },
  { id: 3, code: 'sandy_loam', nameKey: 'soil.sandy_loam', porosity: 0.453, residualTheta: 0.041, wiltingPoint: 0.095, fieldCapacity: 0.207, ks: 3.03e-6, suctionHeadM: 0.1101, brooksCoreyLambda: 0.378, colorHex: 0xb59563 },
  { id: 4, code: 'loam', nameKey: 'soil.loam', porosity: 0.463, residualTheta: 0.027, wiltingPoint: 0.117, fieldCapacity: 0.27, ks: 1.81e-6, suctionHeadM: 0.0889, brooksCoreyLambda: 0.252, colorHex: 0x8f6b47 },
  { id: 5, code: 'silt_loam', nameKey: 'soil.silt_loam', porosity: 0.501, residualTheta: 0.015, wiltingPoint: 0.133, fieldCapacity: 0.33, ks: 1.89e-6, suctionHeadM: 0.1668, brooksCoreyLambda: 0.234, colorHex: 0x9c8566 },
  { id: 6, code: 'clay_loam', nameKey: 'soil.clay_loam', porosity: 0.464, residualTheta: 0.075, wiltingPoint: 0.197, fieldCapacity: 0.318, ks: 2.78e-7, suctionHeadM: 0.2088, brooksCoreyLambda: 0.242, colorHex: 0x8a5d42 },
  { id: 7, code: 'clay', nameKey: 'soil.clay', porosity: 0.475, residualTheta: 0.09, wiltingPoint: 0.272, fieldCapacity: 0.396, ks: 8.33e-8, suctionHeadM: 0.3163, brooksCoreyLambda: 0.165, colorHex: 0x7a4b38 },
  { id: 8, code: 'peat', nameKey: 'soil.peat', porosity: 0.82, residualTheta: 0.08, wiltingPoint: 0.18, fieldCapacity: 0.55, ks: 2.5e-5, suctionHeadM: 0.09, brooksCoreyLambda: 0.3, colorHex: 0x42352c },
  { id: 9, code: 'fractured_rock', nameKey: 'soil.fractured_rock', porosity: 0.15, residualTheta: 0.01, wiltingPoint: 0.02, fieldCapacity: 0.06, ks: 1.5e-5, suctionHeadM: 0.03, brooksCoreyLambda: 0.5, colorHex: 0x73777d },
  { id: 10, code: 'bedrock', nameKey: 'soil.bedrock', porosity: 0.02, residualTheta: 0.002, wiltingPoint: 0.004, fieldCapacity: 0.01, ks: 1.0e-9, suctionHeadM: 0.05, brooksCoreyLambda: 0.2, colorHex: 0x52565c },
  { id: 11, code: 'urban_sealed', nameKey: 'soil.urban_sealed', porosity: 0.015, residualTheta: 0.001, wiltingPoint: 0.002, fieldCapacity: 0.005, ks: 0, suctionHeadM: 0, brooksCoreyLambda: 0.2, colorHex: 0x61656b },
]);

export const DEFAULT_SOIL_PROFILES: Readonly<Record<string, SoilColumnProfile>> = Object.freeze({
  alluvialValley: {
    id: 'alluvialValley',
    layers: [
      { materialId: SOIL_MATERIAL_IDS.LOAM, thicknessM: 0.25 },
      { materialId: SOIL_MATERIAL_IDS.SANDY_LOAM, thicknessM: 0.45 },
      { materialId: SOIL_MATERIAL_IDS.SAND, thicknessM: 0.8 },
      { materialId: SOIL_MATERIAL_IDS.GRAVEL, thicknessM: 1.5 },
      { materialId: SOIL_MATERIAL_IDS.FRACTURED_ROCK, thicknessM: 2.0 },
      { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 3.0 },
    ],
  },
  clayHillslope: {
    id: 'clayHillslope',
    layers: [
      { materialId: SOIL_MATERIAL_IDS.SILT_LOAM, thicknessM: 0.2 },
      { materialId: SOIL_MATERIAL_IDS.CLAY_LOAM, thicknessM: 0.4 },
      { materialId: SOIL_MATERIAL_IDS.CLAY, thicknessM: 0.8 },
      { materialId: SOIL_MATERIAL_IDS.CLAY, thicknessM: 1.2 },
      { materialId: SOIL_MATERIAL_IDS.FRACTURED_ROCK, thicknessM: 1.4 },
      { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 2.5 },
    ],
  },
  urbanCatchment: {
    id: 'urbanCatchment',
    layers: [
      { materialId: SOIL_MATERIAL_IDS.URBAN_SEALED, thicknessM: 0.15 },
      { materialId: SOIL_MATERIAL_IDS.GRAVEL, thicknessM: 0.35 },
      { materialId: SOIL_MATERIAL_IDS.SANDY_LOAM, thicknessM: 0.6 },
      { materialId: SOIL_MATERIAL_IDS.CLAY_LOAM, thicknessM: 1.0 },
      { materialId: SOIL_MATERIAL_IDS.FRACTURED_ROCK, thicknessM: 1.5 },
      { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 2.5 },
    ],
  },
});

export function getSoilMaterial(materialId: number): SoilMaterialSpec {
  const mat = SOIL_MATERIALS[materialId];
  if (!mat || !Number.isInteger(materialId)) {
    throw new RangeError(`Unknown soil materialId: ${materialId}.`);
  }
  return mat;
}

interface ResolvedLayerParams {
  readonly materialId: SoilMaterialId;
  readonly thicknessM: number;
  readonly porosity: number;
  readonly ks: number;
  readonly theta: number;
}

function resolveLayerParams(layer: SoilLayerTemplate, layerIdx: number): ResolvedLayerParams {
  const mat = getSoilMaterial(layer.materialId);
  if (!Number.isFinite(layer.thicknessM) || layer.thicknessM <= 0) {
    throw new RangeError(`Layer ${layerIdx} thicknessM must be finite and > 0, got ${layer.thicknessM}.`);
  }
  const porosity = layer.porosity ?? mat.porosity;
  if (!Number.isFinite(porosity) || porosity <= 0 || porosity > 1) {
    throw new RangeError(`Layer ${layerIdx} porosity must be in (0, 1], got ${porosity}.`);
  }
  const ks = layer.ks ?? mat.ks;
  if (!Number.isFinite(ks) || ks < 0) {
    throw new RangeError(`Layer ${layerIdx} ks must be finite and >= 0, got ${ks}.`);
  }

  const residual = Math.min(mat.residualTheta, porosity);
  let theta: number;
  if (layer.initialSaturation !== undefined) {
    if (!Number.isFinite(layer.initialSaturation)) {
      throw new RangeError(`Layer ${layerIdx} initialSaturation must be finite.`);
    }
    const clampedSat = Math.max(0, Math.min(1, layer.initialSaturation));
    theta = residual + clampedSat * (porosity - residual);
  } else {
    theta = Math.min(mat.fieldCapacity, porosity);
  }

  return {
    materialId: mat.id,
    thicknessM: layer.thicknessM,
    porosity,
    ks,
    theta,
  };
}

function resolveColumnLayers(
  layers: readonly SoilLayerTemplate[],
  expectedCount: number,
): ResolvedLayerParams[] {
  if (layers.length !== expectedCount) {
    throw new RangeError(
      `Soil profile layer count (${layers.length}) must match arena.config.nLayers (${expectedCount}).`,
    );
  }
  return layers.map((layer, idx) => resolveLayerParams(layer, idx));
}

export function applySoilProfileToCell(
  arena: SimStateArena,
  cellIdx: number,
  layers: readonly SoilLayerTemplate[],
): void {
  if (!Number.isInteger(cellIdx) || cellIdx < 0 || cellIdx >= arena.cellCount) {
    throw new RangeError(`cellIdx ${cellIdx} out of bounds [0, ${arena.cellCount - 1}].`);
  }
  const resolved = resolveColumnLayers(layers, arena.config.nLayers);
  for (let l = 0; l < resolved.length; l++) {
    const p = resolved[l]!;
    const idx = layerIndex(arena.cellCount, l, cellIdx);
    arena.layerDz[idx] = p.thicknessM;
    arena.layerPorosity[idx] = p.porosity;
    arena.layerKs[idx] = p.ks;
    arena.layerTheta[idx] = p.theta;
    arena.layerMatId[idx] = p.materialId;
  }
}

/** Fills every cell in the arena with a uniform soil column using fast layer-major fills. */
export function applySoilProfileToArena(
  arena: SimStateArena,
  layers: readonly SoilLayerTemplate[],
): void {
  const resolved = resolveColumnLayers(layers, arena.config.nLayers);
  const { cellCount } = arena;
  for (let l = 0; l < resolved.length; l++) {
    const p = resolved[l]!;
    const start = l * cellCount;
    const end = start + cellCount;
    arena.layerDz.fill(p.thicknessM, start, end);
    arena.layerPorosity.fill(p.porosity, start, end);
    arena.layerKs.fill(p.ks, start, end);
    arena.layerTheta.fill(p.theta, start, end);
    arena.layerMatId.fill(p.materialId, start, end);
  }
}
