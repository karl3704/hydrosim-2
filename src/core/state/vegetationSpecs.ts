export type Season = 'spring' | 'summer' | 'autumn' | 'winter';

export const VEG_TYPES = {
  BARE: 0,
  URBAN: 1,
  GRASS: 2,
  CROPLAND: 3,
  SHRUB: 4,
  DECIDUOUS_FOREST: 5,
  CONIFEROUS_FOREST: 6,
  WETLAND: 7,
} as const;

export type VegTypeId = (typeof VEG_TYPES)[keyof typeof VEG_TYPES];

export type VegTypeCode =
  | 'bare'
  | 'urban'
  | 'grass'
  | 'cropland'
  | 'shrub'
  | 'deciduous_forest'
  | 'coniferous_forest'
  | 'wetland';

export interface VegetationSpec {
  readonly id: VegTypeId;
  readonly code: VegTypeCode;
  readonly nameKey: string;
  readonly maxLai: number;
  readonly seasonalFactor: Readonly<Record<Season, number>>;
  readonly kIntPerLaiM: number;
  readonly manningNMin: number;
  readonly manningNMax: number;
  readonly laiMaturityYears: number;
  /** Fraction of root uptake distributed across soil layers k = 0..3. */
  readonly rootWeights: readonly [number, number, number, number];
  readonly rootMacroporeScale: number;
  readonly cropCoeffKc: number;
}

export const VEGETATION_SPECS: readonly VegetationSpec[] = Object.freeze([
  {
    id: 0,
    code: 'bare',
    nameKey: 'veg.bare',
    maxLai: 0,
    seasonalFactor: { spring: 0, summer: 0, autumn: 0, winter: 0 },
    kIntPerLaiM: 0,
    manningNMin: 0.03,
    manningNMax: 0.03,
    laiMaturityYears: 1,
    rootWeights: [0, 0, 0, 0],
    rootMacroporeScale: 0,
    cropCoeffKc: 0.25,
  },
  {
    id: 1,
    code: 'urban',
    nameKey: 'veg.urban',
    maxLai: 0.2,
    seasonalFactor: { spring: 0.7, summer: 1, autumn: 0.6, winter: 0.3 },
    kIntPerLaiM: 0.0002,
    manningNMin: 0.018,
    manningNMax: 0.022,
    laiMaturityYears: 3,
    rootWeights: [0, 0, 0, 0],
    rootMacroporeScale: 0,
    cropCoeffKc: 0.15,
  },
  {
    id: 2,
    code: 'grass',
    nameKey: 'veg.grass',
    maxLai: 2.8,
    seasonalFactor: { spring: 0.85, summer: 1, autumn: 0.75, winter: 0.4 },
    kIntPerLaiM: 0.0003,
    manningNMin: 0.035,
    manningNMax: 0.055,
    laiMaturityYears: 0.5,
    rootWeights: [0.35, 0.45, 0.2, 0],
    rootMacroporeScale: 0.35,
    cropCoeffKc: 0.95,
  },
  {
    id: 3,
    code: 'cropland',
    nameKey: 'veg.cropland',
    maxLai: 3.5,
    seasonalFactor: { spring: 0.6, summer: 1, autumn: 0.4, winter: 0.15 },
    kIntPerLaiM: 0.00035,
    manningNMin: 0.032,
    manningNMax: 0.05,
    laiMaturityYears: 0.5,
    rootWeights: [0.3, 0.45, 0.25, 0],
    rootMacroporeScale: 0.3,
    cropCoeffKc: 1.0,
  },
  {
    id: 4,
    code: 'shrub',
    nameKey: 'veg.shrub',
    maxLai: 4.0,
    seasonalFactor: { spring: 0.8, summer: 1, autumn: 0.7, winter: 0.35 },
    kIntPerLaiM: 0.00045,
    manningNMin: 0.05,
    manningNMax: 0.085,
    laiMaturityYears: 4,
    rootWeights: [0.2, 0.35, 0.3, 0.15],
    rootMacroporeScale: 0.65,
    cropCoeffKc: 1.0,
  },
  {
    id: 5,
    code: 'deciduous_forest',
    nameKey: 'veg.deciduous_forest',
    maxLai: 6.0,
    seasonalFactor: { spring: 0.75, summer: 1, autumn: 0.55, winter: 0.15 },
    kIntPerLaiM: 0.00055,
    manningNMin: 0.06,
    manningNMax: 0.14,
    laiMaturityYears: 10,
    rootWeights: [0.15, 0.35, 0.3, 0.2],
    rootMacroporeScale: 1.0,
    cropCoeffKc: 1.15,
  },
  {
    id: 6,
    code: 'coniferous_forest',
    nameKey: 'veg.coniferous_forest',
    maxLai: 6.5,
    seasonalFactor: { spring: 0.95, summer: 1, autumn: 0.95, winter: 0.85 },
    kIntPerLaiM: 0.00065,
    manningNMin: 0.065,
    manningNMax: 0.13,
    laiMaturityYears: 12,
    rootWeights: [0.15, 0.35, 0.3, 0.2],
    rootMacroporeScale: 1.0,
    cropCoeffKc: 1.15,
  },
  {
    id: 7,
    code: 'wetland',
    nameKey: 'veg.wetland',
    maxLai: 3.8,
    seasonalFactor: { spring: 0.75, summer: 1, autumn: 0.65, winter: 0.3 },
    kIntPerLaiM: 0.0004,
    manningNMin: 0.055,
    manningNMax: 0.1,
    laiMaturityYears: 1.5,
    rootWeights: [0.3, 0.45, 0.25, 0],
    rootMacroporeScale: 0.5,
    cropCoeffKc: 1.1,
  },
]);

export function getVegetationSpec(vegType: number): VegetationSpec {
  const spec = VEGETATION_SPECS[vegType];
  if (!spec || !Number.isInteger(vegType)) {
    throw new RangeError(`Unknown vegType: ${vegType}.`);
  }
  return spec;
}
