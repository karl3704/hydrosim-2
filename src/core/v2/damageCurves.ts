import { VEG_TYPES, type VegTypeCode, type VegTypeId } from '../state/vegetationSpecs';
import { type BuildingOccupancy, type BuildingStructuralState } from './buildingRegistry';
import { type UncertaintyBandEur } from './defences';

/** Generic ordered uncertainty interval [low, median, high] (low <= median <= high). */
export interface UncertaintyBand {
  readonly low: number;
  readonly median: number;
  readonly high: number;
}

export interface BuildingDamageCurveSpec {
  readonly occupancy: BuildingOccupancy;
  readonly ratios: readonly number[];
  /** Reference 2025 EUR/m^2 single-story footprint replacement value (structure + contents). */
  readonly maxDamagePerM2Eur: number;
  /** Additional asset-value weight per extra story above ground floor. */
  readonly storyValueWeight: number;
  /** Baseline relative uncertainty half-width in [0.25, 0.35]. */
  readonly baseUncertainty: number;
}

export interface LanduseDamageCurveSpec {
  readonly vegType: VegTypeId;
  readonly code: VegTypeCode;
  readonly ratios: readonly number[];
  /** Reference 2025 EUR/m^2 maximum direct flood damage for non-building land cover. */
  readonly maxDamagePerM2Eur: number;
  /** Baseline relative uncertainty half-width in [0.25, 0.35]. */
  readonly baseUncertainty: number;
}

export interface BuildingDamageInput {
  readonly id: number;
  readonly occupancy: BuildingOccupancy;
  readonly footprintAreaM2: number;
  readonly stories?: number;
  readonly maxDepthM: number;
  readonly maxSpeedMs?: number;
  readonly inundationDurationSec?: number;
  readonly structuralState?: BuildingStructuralState;
  readonly cellarFillFraction?: number;
  readonly maxDamagePerM2OverrideEur?: number;
}

export interface BuildingDamageEstimate {
  readonly id: number;
  readonly occupancy: BuildingOccupancy;
  readonly structuralState: BuildingStructuralState;
  readonly footprintAreaM2: number;
  readonly stories: number;
  readonly maxDepthM: number;
  readonly maxSpeedMs: number;
  readonly inundationDurationSec: number;
  readonly damageRatio: UncertaintyBand;
  readonly damageEur: UncertaintyBandEur;
  readonly collapseTriggered: boolean;
}

export interface LanduseDamageInput {
  readonly vegType: VegTypeId;
  readonly areaM2: number;
  readonly maxDepthM: number;
  readonly maxSpeedMs?: number;
  readonly inundationDurationSec?: number;
  readonly maxDamagePerM2OverrideEur?: number;
}

export interface LanduseCellDamageEstimate {
  readonly vegType: VegTypeId;
  readonly code: VegTypeCode;
  readonly areaM2: number;
  readonly damageRatio: UncertaintyBand;
  readonly damageEur: UncertaintyBandEur;
}

/** Standard EU-JRC (Huizinga et al., 2017) Europe depth knots [m]. */
export const EU_JRC_DEPTH_KNOTS_M: readonly number[] = Object.freeze([0, 0.5, 1.0, 1.5, 2.0, 3.0, 4.0, 5.0, 6.0]);

export const ALL_BUILDING_OCCUPANCIES: readonly BuildingOccupancy[] = Object.freeze([
  'residential', 'commercial', 'industrial', 'infrastructure',
]);

export const ALL_LANDUSE_CODES: readonly VegTypeCode[] = Object.freeze([
  'bare', 'urban', 'grass', 'cropland', 'shrub', 'deciduous_forest', 'coniferous_forest', 'wetland',
]);

/** EU-JRC Europe building depth-damage functions & 2025 EUR/m^2 reference values. */
export const EU_JRC_BUILDING_CURVES: Readonly<Record<BuildingOccupancy, BuildingDamageCurveSpec>> = Object.freeze({
  residential: {
    occupancy: 'residential', ratios: Object.freeze([0, 0.25, 0.4, 0.5, 0.6, 0.75, 0.85, 0.95, 1.0]),
    maxDamagePerM2Eur: 1150, storyValueWeight: 0.35, baseUncertainty: 0.25,
  },
  commercial: {
    occupancy: 'commercial', ratios: Object.freeze([0, 0.15, 0.3, 0.45, 0.55, 0.75, 0.9, 1.0, 1.0]),
    maxDamagePerM2Eur: 1450, storyValueWeight: 0.35, baseUncertainty: 0.28,
  },
  industrial: {
    occupancy: 'industrial', ratios: Object.freeze([0, 0.15, 0.27, 0.4, 0.52, 0.7, 0.85, 0.95, 1.0]),
    maxDamagePerM2Eur: 1050, storyValueWeight: 0.3, baseUncertainty: 0.32,
  },
  infrastructure: {
    occupancy: 'infrastructure', ratios: Object.freeze([0, 0.2, 0.42, 0.55, 0.65, 0.8, 0.9, 0.96, 1.0]),
    maxDamagePerM2Eur: 1600, storyValueWeight: 0.25, baseUncertainty: 0.34,
  },
});

/** EU-JRC Europe non-building landuse depth-damage functions indexed by VegTypeId (0..7). */
export const EU_JRC_LANDUSE_CURVES: readonly LanduseDamageCurveSpec[] = Object.freeze([
  { vegType: VEG_TYPES.BARE, code: 'bare', ratios: Object.freeze([0, 0.08, 0.16, 0.25, 0.35, 0.5, 0.65, 0.8, 1.0]), maxDamagePerM2Eur: 0.15, baseUncertainty: 0.35 },
  { vegType: VEG_TYPES.URBAN, code: 'urban', ratios: Object.freeze([0, 0.2, 0.4, 0.55, 0.65, 0.8, 0.9, 0.95, 1.0]), maxDamagePerM2Eur: 45, baseUncertainty: 0.3 },
  { vegType: VEG_TYPES.GRASS, code: 'grass', ratios: Object.freeze([0, 0.15, 0.3, 0.42, 0.55, 0.7, 0.82, 0.92, 1.0]), maxDamagePerM2Eur: 0.35, baseUncertainty: 0.35 },
  { vegType: VEG_TYPES.CROPLAND, code: 'cropland', ratios: Object.freeze([0, 0.3, 0.55, 0.65, 0.75, 0.85, 0.95, 1.0, 1.0]), maxDamagePerM2Eur: 1.2, baseUncertainty: 0.32 },
  { vegType: VEG_TYPES.SHRUB, code: 'shrub', ratios: Object.freeze([0, 0.05, 0.12, 0.2, 0.3, 0.45, 0.6, 0.75, 0.9]), maxDamagePerM2Eur: 0.1, baseUncertainty: 0.35 },
  { vegType: VEG_TYPES.DECIDUOUS_FOREST, code: 'deciduous_forest', ratios: Object.freeze([0, 0.03, 0.08, 0.14, 0.22, 0.35, 0.5, 0.65, 0.8]), maxDamagePerM2Eur: 0.08, baseUncertainty: 0.35 },
  { vegType: VEG_TYPES.CONIFEROUS_FOREST, code: 'coniferous_forest', ratios: Object.freeze([0, 0.05, 0.12, 0.2, 0.3, 0.45, 0.6, 0.75, 0.9]), maxDamagePerM2Eur: 0.12, baseUncertainty: 0.35 },
  { vegType: VEG_TYPES.WETLAND, code: 'wetland', ratios: Object.freeze([0, 0, 0, 0, 0, 0, 0, 0, 0]), maxDamagePerM2Eur: 0, baseUncertainty: 0.35 },
]);

export const VELOCITY_DAMAGE_THRESHOLD_MS = 0.5;
export const MAX_VELOCITY_DAMAGE_BOOST = 0.35;
export const MAX_DURATION_DAMAGE_BOOST = 0.25;
export const DURATION_DECAY_HOURS = 36;
export const MAX_UNCERTAINTY_HALF_WIDTH = 0.4;
export const MAX_VELOCITY_UNCERTAINTY_BOOST = 0.08;
export const COLLAPSE_MIN_DAMAGE_RATIO = 0.85;
export const COLLAPSE_DEMOLITION_MULTIPLIER = 1.12;
export const DAMAGED_MIN_DAMAGE_RATIO = 0.35;
export const DAMAGED_MULTIPLIER = 1.15;
export const CELLAR_DAMAGE_BONUS = 0.08;
export const WET_DAMAGE_THRESHOLD_M = 1e-4;
/**
 * Session 28.1: water in a cellar counts as building damage only once it stands at least
 * 10 cm deep on the cellar floor (a damp floor or a few litres through a light well do not).
 */
export const CELLAR_DAMAGE_THRESHOLD_M = 0.1;

/** Cellar fill fraction that counts as damage: 0 below 10 cm standing water, else volume / capacity. */
export function computeDamagingCellarFraction(cellarVolumeM3: number, cellarCapacityM3: number, footprintAreaM2: number): number {
  if (!(cellarCapacityM3 > 0) || !(footprintAreaM2 > 0) || !(cellarVolumeM3 > 0)) return 0;
  if (cellarVolumeM3 / footprintAreaM2 < CELLAR_DAMAGE_THRESHOLD_M) return 0;
  return Math.min(1, cellarVolumeM3 / cellarCapacityM3);
}
/** Standard flood-hazard threshold (10 cm) for flooded area, affected buildings, and duration (P1-4). */
export const FLOOD_HAZARD_THRESHOLD_M = 0.1;
export const ZERO_BAND: UncertaintyBandEur = Object.freeze({ low: 0, median: 0, high: 0 });

export function assertNonNegativeFinite(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be finite and >= 0, got ${value}.`);
  }
}

/** Piecewise-linear interpolation along EU-JRC depth-damage knots, clamped to [0, 1]. */
export function interpolateDamageCurve(ratios: readonly number[], depthM: number): number {
  assertNonNegativeFinite(depthM, 'depthM');
  if (depthM <= 0 || ratios.length === 0) return 0;
  const lastIdx = Math.min(EU_JRC_DEPTH_KNOTS_M.length, ratios.length) - 1;
  if (depthM >= EU_JRC_DEPTH_KNOTS_M[lastIdx]!) return Math.min(1, Math.max(0, ratios[lastIdx]!));

  for (let i = 0; i < lastIdx; i++) {
    const d0 = EU_JRC_DEPTH_KNOTS_M[i]!;
    const d1 = EU_JRC_DEPTH_KNOTS_M[i + 1]!;
    if (depthM <= d1) {
      const t = d1 > d0 ? (depthM - d0) / (d1 - d0) : 0;
      const r0 = ratios[i]!;
      const r1 = ratios[i + 1]!;
      return Math.min(1, Math.max(0, r0 + t * (r1 - r0)));
    }
  }
  return Math.min(1, Math.max(0, ratios[lastIdx]!));
}

/** Smooth monotonic velocity damage multiplier >= 1.0 (1.0 for v <= 0.5 m/s, saturating at 1.35). */
export function computeVelocityDamageModifier(speedMs: number): number {
  assertNonNegativeFinite(speedMs, 'speedMs');
  if (speedMs <= VELOCITY_DAMAGE_THRESHOLD_MS) return 1;
  return 1 + MAX_VELOCITY_DAMAGE_BOOST * (1 - Math.exp(-0.6 * (speedMs - VELOCITY_DAMAGE_THRESHOLD_MS)));
}

/** Smooth monotonic inundation duration multiplier >= 1.0 (saturating at 1.25 over multi-day floods). */
export function computeDurationDamageModifier(durationSec: number): number {
  assertNonNegativeFinite(durationSec, 'durationSec');
  if (durationSec <= 0) return 1;
  return 1 + MAX_DURATION_DAMAGE_BOOST * (1 - Math.exp(-(durationSec / 3600) / DURATION_DECAY_HOURS));
}

/** Velocity-driven upper uncertainty widening keeping half-widths inside [25%, 40%]. */
export function computeVelocityUncertaintyBoost(speedMs: number): number {
  assertNonNegativeFinite(speedMs, 'speedMs');
  if (speedMs <= VELOCITY_DAMAGE_THRESHOLD_MS) return 0;
  return MAX_VELOCITY_UNCERTAINTY_BOOST * (1 - Math.exp(-0.6 * (speedMs - VELOCITY_DAMAGE_THRESHOLD_MS)));
}

/** Builds an honest [low, median, high] band; optionally clamps bounds to [0, maxValue]. */
export function buildUncertaintyBand(
  median: number,
  lowHalfWidth: number,
  highHalfWidth: number,
  maxValue?: number,
): UncertaintyBand {
  if (median <= 0) return ZERO_BAND;
  const low = Math.max(0, median * (1 - lowHalfWidth));
  const rawHigh = median * (1 + highHalfWidth);
  const high = maxValue !== undefined ? Math.min(maxValue, rawHigh) : rawHigh;
  return { low, median, high: Math.max(median, high) };
}

export function addUncertaintyBands(a: UncertaintyBand, b: UncertaintyBand): UncertaintyBand {
  return { low: a.low + b.low, median: a.median + b.median, high: a.high + b.high };
}

export function getLanduseDamageCurve(vegType: number): LanduseDamageCurveSpec {
  const spec = EU_JRC_LANDUSE_CURVES[vegType];
  if (!spec || !Number.isInteger(vegType)) {
    throw new RangeError(`Unknown landuse/vegType for EU-JRC damage curve: ${vegType}.`);
  }
  return spec;
}

/** Evaluates EU-JRC non-building landuse damage with velocity/duration modifiers & uncertainty band. */
export function evaluateLanduseDamage(input: LanduseDamageInput): LanduseCellDamageEstimate {
  const curve = getLanduseDamageCurve(input.vegType);
  const maxSpeedMs = input.maxSpeedMs ?? 0;
  const inundationDurationSec = input.inundationDurationSec ?? 0;
  const maxDamagePerM2 = input.maxDamagePerM2OverrideEur ?? curve.maxDamagePerM2Eur;

  assertNonNegativeFinite(input.areaM2, 'areaM2');
  assertNonNegativeFinite(input.maxDepthM, 'maxDepthM');
  assertNonNegativeFinite(maxSpeedMs, 'maxSpeedMs');
  assertNonNegativeFinite(inundationDurationSec, 'inundationDurationSec');
  assertNonNegativeFinite(maxDamagePerM2, 'maxDamagePerM2OverrideEur');

  const rDepth = interpolateDamageCurve(curve.ratios, input.maxDepthM);
  const rMedian = Math.min(1, rDepth * computeVelocityDamageModifier(maxSpeedMs) * computeDurationDamageModifier(inundationDurationSec));
  const lowHalf = curve.baseUncertainty;
  const highHalf = Math.min(MAX_UNCERTAINTY_HALF_WIDTH, curve.baseUncertainty + computeVelocityUncertaintyBoost(maxSpeedMs));

  return {
    vegType: curve.vegType, code: curve.code, areaM2: input.areaM2,
    damageRatio: buildUncertaintyBand(rMedian, lowHalf, highHalf),
    damageEur: buildUncertaintyBand(rMedian * input.areaM2 * maxDamagePerM2, lowHalf, highHalf),
  };
}
