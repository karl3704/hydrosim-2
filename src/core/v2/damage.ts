import { NO_BUILDING, type SimStateArena } from '../state/arena';
import { type VegTypeCode } from '../state/vegetationSpecs';
import { desingularizeVelocity } from '../swe/hllFlux';
import { type BuildingOccupancy } from './buildingRegistry';
import {
  CELLAR_DAMAGE_BONUS, COLLAPSE_DEMOLITION_MULTIPLIER, COLLAPSE_MIN_DAMAGE_RATIO,
  DAMAGED_MIN_DAMAGE_RATIO, DAMAGED_MULTIPLIER, EU_JRC_BUILDING_CURVES,
  MAX_UNCERTAINTY_HALF_WIDTH, WET_DAMAGE_THRESHOLD_M, ZERO_BAND,
  addUncertaintyBands, assertNonNegativeFinite, buildUncertaintyBand,
  computeDurationDamageModifier, computeVelocityDamageModifier, computeVelocityUncertaintyBoost,
  evaluateLanduseDamage, interpolateDamageCurve,
  type BuildingDamageEstimate, type BuildingDamageInput, type UncertaintyBand,
} from './damageCurves';
import {
  assertTrackerMatch, createLanduseBuckets, createOccupancyBuckets,
  resolveBuildingPeakHazard, resolveCellLanduseCurve, unwrapBuildings,
  type BuildingListInput, type DamageHazardTracker, type LanduseDamageSummary, type OccupancyDamageSummary,
} from './damageTracker';
import {
  evaluateDefenceBenefitCost, type DefenceBenefitCostSummary,
  type DefenceBudgetLedger, type UncertaintyBandEur,
} from './defences';

export * from './damageCurves';
export {
  createDamageHazardTracker, recordDamageHazardStep, resetDamageHazardTracker,
  type BuildingListInput, type DamageHazardTracker, type LanduseDamageSummary, type OccupancyDamageSummary,
} from './damageTracker';
export { type UncertaintyBandEur };

export interface FloodDamageAssessment {
  readonly buildings: readonly BuildingDamageEstimate[];
  readonly byOccupancy: Readonly<Record<BuildingOccupancy, OccupancyDamageSummary>>;
  readonly byLanduse: Readonly<Record<VegTypeCode, LanduseDamageSummary>>;
  readonly buildingDamageEur: UncertaintyBandEur;
  readonly landuseDamageEur: UncertaintyBandEur;
  readonly totalDamageEur: UncertaintyBandEur;
  readonly affectedBuildingCount: number;
  readonly damagedBuildingCount: number;
  readonly collapsedBuildingCount: number;
  readonly floodedAreaM2: number;
  readonly maxDepthM: number;
  readonly maxSpeedMs: number;
  readonly uncertaintyHalfWidthRange: readonly [number, number];
}

export interface DamageAssessmentOptions {
  readonly defaultDurationSec?: number;
  readonly skipLanduseUnderBuildings?: boolean;
  readonly assetValueScale?: number;
  readonly buildingMaxDamageOverridesEur?: Readonly<Partial<Record<BuildingOccupancy, number>>>;
  readonly landuseMaxDamageOverridesEur?: Readonly<Partial<Record<VegTypeCode, number>>>;
}

export type EconomicViability = 'yes' | 'uncertain' | 'no';

export interface DefenceDamageRoiSummary {
  readonly baselineDamageEur: UncertaintyBandEur;
  readonly defendedDamageEur: UncertaintyBandEur;
  readonly avoidedDamageEur: UncertaintyBandEur;
  readonly damageReductionFraction: UncertaintyBand;
  readonly benefitCost: DefenceBenefitCostSummary;
  readonly roi: UncertaintyBand;
  readonly economicallyViable: EconomicViability;
}

/** Evaluates EU-JRC building damage with velocity/duration modifiers, collapse jump & uncertainty band. */
export function evaluateBuildingDamage(input: BuildingDamageInput): BuildingDamageEstimate {
  const curve = EU_JRC_BUILDING_CURVES[input.occupancy];
  const stories = input.stories ?? 1;
  const maxSpeedMs = input.maxSpeedMs ?? 0;
  const inundationDurationSec = input.inundationDurationSec ?? 0;
  const structuralState = input.structuralState ?? 'intact';
  const cellarFillFraction = input.cellarFillFraction ?? 0;
  const maxDamagePerM2 = input.maxDamagePerM2OverrideEur ?? curve.maxDamagePerM2Eur;

  assertNonNegativeFinite(input.footprintAreaM2, 'footprintAreaM2');
  if (!Number.isInteger(stories) || stories < 1) throw new RangeError(`stories must be integer >= 1, got ${stories}.`);
  assertNonNegativeFinite(input.maxDepthM, 'maxDepthM');
  assertNonNegativeFinite(maxSpeedMs, 'maxSpeedMs');
  assertNonNegativeFinite(inundationDurationSec, 'inundationDurationSec');
  assertNonNegativeFinite(maxDamagePerM2, 'maxDamagePerM2OverrideEur');
  if (!Number.isFinite(cellarFillFraction) || cellarFillFraction < 0 || cellarFillFraction > 1) {
    throw new RangeError(`cellarFillFraction must be in [0, 1], got ${cellarFillFraction}.`);
  }

  const rDepth = interpolateDamageCurve(curve.ratios, input.maxDepthM);
  const rBase = Math.min(
    1,
    (rDepth + cellarFillFraction * CELLAR_DAMAGE_BONUS)
      * computeVelocityDamageModifier(maxSpeedMs)
      * computeDurationDamageModifier(inundationDurationSec),
  );

  let rMedian = rBase;
  let assetMultiplier = 1;
  if (structuralState === 'collapsed') {
    rMedian = Math.min(1, Math.max(rBase, COLLAPSE_MIN_DAMAGE_RATIO + (1 - COLLAPSE_MIN_DAMAGE_RATIO) * rDepth));
    assetMultiplier = COLLAPSE_DEMOLITION_MULTIPLIER;
  } else if (structuralState === 'damaged') {
    rMedian = Math.min(1, Math.max(rBase * DAMAGED_MULTIPLIER, DAMAGED_MIN_DAMAGE_RATIO));
  }

  const lowHalf = curve.baseUncertainty;
  const highHalf = Math.min(MAX_UNCERTAINTY_HALF_WIDTH, curve.baseUncertainty + computeVelocityUncertaintyBoost(maxSpeedMs));
  const assetValueEur = input.footprintAreaM2 * maxDamagePerM2 * (1 + curve.storyValueWeight * (stories - 1)) * assetMultiplier;

  return {
    id: input.id, occupancy: input.occupancy, structuralState, footprintAreaM2: input.footprintAreaM2,
    stories, maxDepthM: input.maxDepthM, maxSpeedMs, inundationDurationSec,
    damageRatio: buildUncertaintyBand(rMedian, lowHalf, highHalf, 1),
    damageEur: buildUncertaintyBand(rMedian * assetValueEur, lowHalf, highHalf),
    collapseTriggered: structuralState === 'collapsed',
  };
}

/** Assesses catchment-wide building + landuse flood damage with mandatory [low, median, high] bands. */
export function assessFloodDamage(
  arena: SimStateArena,
  buildings?: BuildingListInput,
  tracker?: DamageHazardTracker | null,
  options: DamageAssessmentOptions = {},
): FloodDamageAssessment {
  if (tracker) assertTrackerMatch(arena, tracker);
  const defaultDurationSec = options.defaultDurationSec ?? 0;
  const skipUnderBuildings = options.skipLanduseUnderBuildings ?? true;
  const assetValueScale = options.assetValueScale ?? 1;
  assertNonNegativeFinite(defaultDurationSec, 'defaultDurationSec');
  assertNonNegativeFinite(assetValueScale, 'assetValueScale');

  const cellArea = arena.config.dx * arena.config.dx;
  const byOccupancy = createOccupancyBuckets();
  const byLanduse = createLanduseBuckets();
  const buildingEstimates: BuildingDamageEstimate[] = [];
  let buildingDamageEur: UncertaintyBandEur = ZERO_BAND;
  let affectedBuildingCount = 0; let damagedBuildingCount = 0; let collapsedBuildingCount = 0;
  let maxDepthM = 0; let maxSpeedMs = 0;

  for (const b of unwrapBuildings(buildings)) {
      const haz = resolveBuildingPeakHazard(arena, b, tracker ?? null);
      const durationSec = tracker ? (tracker.buildingInundationSec.get(b.id) ?? defaultDurationSec) : defaultDurationSec;
      const cellarFrac = b.cellarCapacityM3 > 0 ? Math.min(1, b.cellarVolumeM3 / b.cellarCapacityM3) : 0;
      const baseMax = options.buildingMaxDamageOverridesEur?.[b.occupancy] ?? EU_JRC_BUILDING_CURVES[b.occupancy].maxDamagePerM2Eur;
      const est = evaluateBuildingDamage({
        id: b.id, occupancy: b.occupancy, footprintAreaM2: b.footprintIndices.length * cellArea,
        stories: b.stories, maxDepthM: haz.depthM, maxSpeedMs: haz.speedMs, inundationDurationSec: durationSec,
        structuralState: b.structuralState, cellarFillFraction: cellarFrac,
        maxDamagePerM2OverrideEur: baseMax * assetValueScale,
      });
      buildingEstimates.push(est);
      buildingDamageEur = addUncertaintyBands(buildingDamageEur, est.damageEur);
      const occ = byOccupancy[b.occupancy];
      occ.totalCount += 1; occ.damageEur = addUncertaintyBands(occ.damageEur, est.damageEur);
      if (est.damageEur.median > 0) { occ.affectedCount += 1; affectedBuildingCount += 1; }
      if (est.structuralState === 'damaged') { occ.damagedCount += 1; damagedBuildingCount += 1; }
      if (est.structuralState === 'collapsed') { occ.collapsedCount += 1; collapsedBuildingCount += 1; }
    if (haz.depthM > maxDepthM) maxDepthM = haz.depthM;
    if (haz.speedMs > maxSpeedMs) maxSpeedMs = haz.speedMs;
  }

  let landuseDamageEur: UncertaintyBandEur = ZERO_BAND;
  let floodedAreaM2 = 0;
  const { cellCount, buildingId, h, qx, qy } = arena;
  for (let i = 0; i < cellCount; i++) {
    const d = tracker ? (tracker.maxDepthM[i] ?? 0) : (h[i] ?? 0);
    if (d <= WET_DAMAGE_THRESHOLD_M) continue;
    const speed = tracker
      ? (tracker.maxSpeedMs[i] ?? 0)
      : Math.hypot(desingularizeVelocity(d, qx[i] ?? 0), desingularizeVelocity(d, qy[i] ?? 0));
    if (d > maxDepthM) maxDepthM = d;
    if (speed > maxSpeedMs) maxSpeedMs = speed;
    floodedAreaM2 += cellArea;
    if (skipUnderBuildings && (buildingId[i] ?? NO_BUILDING) !== NO_BUILDING) continue;

    const curve = resolveCellLanduseCurve(arena, i);
    const durationSec = tracker ? (tracker.inundationSec[i] ?? defaultDurationSec) : defaultDurationSec;
    const baseMax = options.landuseMaxDamageOverridesEur?.[curve.code] ?? curve.maxDamagePerM2Eur;
    const cellEst = evaluateLanduseDamage({
      vegType: curve.vegType, areaM2: cellArea, maxDepthM: d, maxSpeedMs: speed,
      inundationDurationSec: durationSec, maxDamagePerM2OverrideEur: baseMax * assetValueScale,
    });
    byLanduse[curve.code].floodedAreaM2 += cellArea;
    byLanduse[curve.code].damageEur = addUncertaintyBands(byLanduse[curve.code].damageEur, cellEst.damageEur);
    landuseDamageEur = addUncertaintyBands(landuseDamageEur, cellEst.damageEur);
  }

  return {
    buildings: buildingEstimates, byOccupancy, byLanduse, buildingDamageEur, landuseDamageEur,
    totalDamageEur: addUncertaintyBands(buildingDamageEur, landuseDamageEur),
    affectedBuildingCount, damagedBuildingCount, collapsedBuildingCount,
    floodedAreaM2, maxDepthM, maxSpeedMs, uncertaintyHalfWidthRange: [0.25, MAX_UNCERTAINTY_HALF_WIDTH],
  };
}

function unwrapBand(input: FloodDamageAssessment | UncertaintyBandEur): UncertaintyBandEur {
  return 'totalDamageEur' in input ? input.totalDamageEur : input;
}

/** Computes correlated avoided-damage uncertainty band (baseline - defended) with low <= median <= high. */
export function computeAvoidedDamageBand(
  baseline: FloodDamageAssessment | UncertaintyBandEur,
  defended: FloodDamageAssessment | UncertaintyBandEur,
): UncertaintyBandEur {
  const b = unwrapBand(baseline); const d = unwrapBand(defended);
  const rawLow = b.low - d.low; const rawMed = b.median - d.median; const rawHigh = b.high - d.high;
  return { low: Math.min(rawLow, rawMed, rawHigh), median: rawMed, high: Math.max(rawLow, rawMed, rawHigh) };
}

/** Links EU-JRC avoided flood damage bands directly to DefenceBudgetLedger via evaluateDefenceBenefitCost. */
export function evaluateDefenceDamageRoi(params: {
  readonly ledger: DefenceBudgetLedger;
  readonly baselineDamage: FloodDamageAssessment | UncertaintyBandEur;
  readonly defendedDamage: FloodDamageAssessment | UncertaintyBandEur;
  readonly useNpvCost?: boolean;
}): DefenceDamageRoiSummary {
  const baselineDamageEur = unwrapBand(params.baselineDamage);
  const defendedDamageEur = unwrapBand(params.defendedDamage);
  const avoidedDamageEur = computeAvoidedDamageBand(baselineDamageEur, defendedDamageEur);
  const benefitCost = evaluateDefenceBenefitCost(params.ledger, avoidedDamageEur, params.useNpvCost ?? true);

  const ratioRoi = (net: number): number =>
    benefitCost.costBasisEur > 0 ? net / benefitCost.costBasisEur : net > 0 ? Infinity : net < 0 ? -Infinity : 0;
  const roi: UncertaintyBand = {
    low: ratioRoi(benefitCost.netBenefitEur.low),
    median: ratioRoi(benefitCost.netBenefitEur.median),
    high: ratioRoi(benefitCost.netBenefitEur.high),
  };

  const rL = baselineDamageEur.low > 0 ? avoidedDamageEur.low / baselineDamageEur.low : 0;
  const rM = baselineDamageEur.median > 0 ? avoidedDamageEur.median / baselineDamageEur.median : 0;
  const rH = baselineDamageEur.high > 0 ? avoidedDamageEur.high / baselineDamageEur.high : 0;
  const damageReductionFraction: UncertaintyBand = { low: Math.min(rL, rM, rH), median: rM, high: Math.max(rL, rM, rH) };
  const economicallyViable: EconomicViability = benefitCost.benefitCostRatio.low >= 1
    ? 'yes' : benefitCost.benefitCostRatio.high < 1 ? 'no' : 'uncertain';

  return {
    baselineDamageEur, defendedDamageEur, avoidedDamageEur,
    damageReductionFraction, benefitCost, roi, economicallyViable,
  };
}
