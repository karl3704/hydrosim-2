import { describe, expect, it } from 'vitest';
import { SimEngine } from '../../src/core/engine/simEngine';
import { cellIndex, createSimStateArena } from '../../src/core/state/arena';
import { DEFAULT_SOIL_PROFILES, applySoilProfileToArena } from '../../src/core/state/soilProfiles';
import { VEG_TYPES } from '../../src/core/state/vegetationSpecs';
import { CpuTsBackend } from '../../src/core/swe/stepSwe';
import { applyVegetationToArena } from '../../src/core/vegetation/interception';
import { createBuildingSystem, stepBuildings } from '../../src/core/v2/buildings';
import {
  ALL_BUILDING_OCCUPANCIES, COLLAPSE_MIN_DAMAGE_RATIO, EU_JRC_BUILDING_CURVES, EU_JRC_LANDUSE_CURVES,
  assessFloodDamage, computeAvoidedDamageBand, computeDurationDamageModifier, computeVelocityDamageModifier,
  createDamageHazardTracker, evaluateBuildingDamage, evaluateDefenceDamageRoi, evaluateLanduseDamage,
  interpolateDamageCurve, recordDamageHazardStep, resetDamageHazardTracker, type UncertaintyBand,
} from '../../src/core/v2/damage';
import {
  applyDefence, computeDefenceBudgetLedger, createDefenceSystem, evaluateDefenceBenefitCost,
} from '../../src/core/v2/defences';

function makeArena(nx = 16, ny = 16, dx = 2) {
  const arena = createSimStateArena({ nx, ny, dx, nLayers: 6, tileSize: 16 });
  applySoilProfileToArena(arena, Object.values(DEFAULT_SOIL_PROFILES)[0]!.layers);
  applyVegetationToArena(arena, VEG_TYPES.GRASS, 2, 'summer', true);
  arena.landuseId.fill(VEG_TYPES.GRASS);
  arena.z.fill(10);
  return arena;
}

function expectStrictPositiveBand(band: UncertaintyBand): void {
  expect(Number.isFinite(band.low) && Number.isFinite(band.median) && Number.isFinite(band.high)).toBe(true);
  expect(band.low).toBeGreaterThan(0);
  expect(band.low).toBeLessThan(band.median);
  expect(band.median).toBeLessThan(band.high);
}

function expectOrderedBand(band: UncertaintyBand): void {
  expect(band.low).toBeLessThanOrEqual(band.median);
  expect(band.median).toBeLessThanOrEqual(band.high);
}

describe('v2 EU-JRC Damage Engine', () => {
  it('enforces depth, velocity, and duration monotonicity across all occupancies and landuse classes', () => {
    const depths = [0, 0.1, 0.5, 1.0, 1.5, 2.0, 3.0, 4.0, 5.0, 6.0, 8.0];
    expect(interpolateDamageCurve(EU_JRC_BUILDING_CURVES.residential.ratios, 0)).toBe(0);
    expect(interpolateDamageCurve(EU_JRC_BUILDING_CURVES.residential.ratios, 0.5)).toBeCloseTo(0.25, 6);
    expect(interpolateDamageCurve(EU_JRC_BUILDING_CURVES.residential.ratios, 1.0)).toBeCloseTo(0.4, 6);

    for (const occupancy of ALL_BUILDING_OCCUPANCIES) {
      let prev = evaluateBuildingDamage({ id: 1, occupancy, footprintAreaM2: 100, stories: 2, maxDepthM: 0 });
      expect(prev.damageEur).toEqual({ low: 0, median: 0, high: 0 });
      for (let i = 1; i < depths.length; i++) {
        const cur = evaluateBuildingDamage({ id: 1, occupancy, footprintAreaM2: 100, stories: 2, maxDepthM: depths[i]! });
        expect(cur.damageEur.low).toBeGreaterThanOrEqual(prev.damageEur.low);
        expect(cur.damageEur.median).toBeGreaterThanOrEqual(prev.damageEur.median);
        expect(cur.damageEur.high).toBeGreaterThanOrEqual(prev.damageEur.high);
        expectStrictPositiveBand(cur.damageEur);
        expectOrderedBand(cur.damageRatio);
        prev = cur;
      }
    }

    for (const lu of EU_JRC_LANDUSE_CURVES) {
      let prev = evaluateLanduseDamage({ vegType: lu.vegType, areaM2: 200, maxDepthM: 0 });
      for (let i = 1; i < depths.length; i++) {
        const cur = evaluateLanduseDamage({ vegType: lu.vegType, areaM2: 200, maxDepthM: depths[i]! });
        expect(cur.damageEur.low).toBeGreaterThanOrEqual(prev.damageEur.low);
        expect(cur.damageEur.median).toBeGreaterThanOrEqual(prev.damageEur.median);
        expect(cur.damageEur.high).toBeGreaterThanOrEqual(prev.damageEur.high);
        if (lu.vegType === VEG_TYPES.WETLAND) expect(cur.damageEur).toEqual({ low: 0, median: 0, high: 0 });
        else expectStrictPositiveBand(cur.damageEur);
        prev = cur;
      }
    }

    // Velocity & duration modifiers stay monotonic and widen upper uncertainty inside [25%, 40%]
    expect(computeVelocityDamageModifier(0.5)).toBe(1);
    let prevVel = evaluateBuildingDamage({ id: 2, occupancy: 'commercial', footprintAreaM2: 80, maxDepthM: 1.0, maxSpeedMs: 0 });
    for (const speed of [0.5, 1.0, 2.0, 4.0]) {
      const cur = evaluateBuildingDamage({ id: 2, occupancy: 'commercial', footprintAreaM2: 80, maxDepthM: 1.0, maxSpeedMs: speed });
      expect(cur.damageEur.low).toBeGreaterThanOrEqual(prevVel.damageEur.low);
      expect(cur.damageEur.median).toBeGreaterThanOrEqual(prevVel.damageEur.median);
      expect(cur.damageEur.high).toBeGreaterThanOrEqual(prevVel.damageEur.high);
      prevVel = cur;
    }
    const highHalfWidth = prevVel.damageEur.high / prevVel.damageEur.median - 1;
    expect(highHalfWidth).toBeGreaterThan(EU_JRC_BUILDING_CURVES.commercial.baseUncertainty);
    expect(highHalfWidth).toBeLessThanOrEqual(0.4 + 1e-9);

    expect(computeDurationDamageModifier(0)).toBe(1);
    let prevDur = evaluateBuildingDamage({ id: 3, occupancy: 'industrial', footprintAreaM2: 120, maxDepthM: 1.0, inundationDurationSec: 0 });
    for (const dur of [3600, 21600, 86400, 259200]) {
      const cur = evaluateBuildingDamage({ id: 3, occupancy: 'industrial', footprintAreaM2: 120, maxDepthM: 1.0, inundationDurationSec: dur });
      expect(cur.damageEur.low).toBeGreaterThan(prevDur.damageEur.low);
      expect(cur.damageEur.median).toBeGreaterThan(prevDur.damageEur.median);
      expect(cur.damageEur.high).toBeGreaterThan(prevDur.damageEur.high);
      prevDur = cur;
    }
  });

  it('produces a sharp building-collapse damage jump and reflects cellar seepage & live stepBuildings', () => {
    const base = { id: 10, occupancy: 'residential' as const, footprintAreaM2: 100, stories: 2, maxDepthM: 0.8, maxSpeedMs: 1.5 };
    const intact = evaluateBuildingDamage({ ...base, structuralState: 'intact' });
    const damaged = evaluateBuildingDamage({ ...base, structuralState: 'damaged' });
    const collapsed = evaluateBuildingDamage({ ...base, structuralState: 'collapsed' });

    expect(intact.collapseTriggered).toBe(false);
    expect(collapsed.collapseTriggered).toBe(true);
    expect(damaged.damageEur.median).toBeGreaterThan(intact.damageEur.median);
    expect(collapsed.damageRatio.median).toBeGreaterThanOrEqual(COLLAPSE_MIN_DAMAGE_RATIO);
    expect(collapsed.damageEur.median).toBeGreaterThan(damaged.damageEur.median * 1.5);
    expectStrictPositiveBand(collapsed.damageEur);

    // At 6 m depth, collapse still exceeds intact due to demolition & debris clearance surcharge
    const deepIntact = evaluateBuildingDamage({ id: 11, occupancy: 'infrastructure', footprintAreaM2: 100, maxDepthM: 6.0, structuralState: 'intact' });
    const deepCollapsed = evaluateBuildingDamage({ id: 11, occupancy: 'infrastructure', footprintAreaM2: 100, maxDepthM: 6.0, structuralState: 'collapsed' });
    expect(deepCollapsed.damageEur.median).toBeGreaterThan(deepIntact.damageEur.median);
    expectStrictPositiveBand(deepCollapsed.damageEur);

    // Cellar seepage increases damage monotonically
    const dryCellar = evaluateBuildingDamage({ id: 12, occupancy: 'residential', footprintAreaM2: 100, maxDepthM: 0.4, cellarFillFraction: 0 });
    const wetCellar = evaluateBuildingDamage({ id: 12, occupancy: 'residential', footprintAreaM2: 100, maxDepthM: 0.4, cellarFillFraction: 0.8 });
    expect(wetCellar.damageEur.median).toBeGreaterThan(dryCellar.damageEur.median);

    // Live stepBuildings collapse integration
    const arena = makeArena(16, 16, 2);
    const bsys = createBuildingSystem(arena, [
      { id: 1, occupancy: 'residential', stories: 2, footprintCells: [[8, 8], [9, 8]], resilienceThreshold: 2.0 },
    ]);
    const adj = cellIndex(16, 7, 8);
    arena.h[adj] = 1.5;
    arena.qx[adj] = 4.5; // v = 3 m/s => h*v = 4.5 > 2.0
    const beforeAssess = assessFloodDamage(arena, bsys);
    expect(stepBuildings(arena, bsys, 1.0, { simTimeSec: 10 }).newlyCollapsedIds).toEqual([1]);
    const afterAssess = assessFloodDamage(arena, bsys);
    expect(afterAssess.collapsedBuildingCount).toBe(1);
    expect(afterAssess.buildingDamageEur.median).toBeGreaterThan(beforeAssess.buildingDamageEur.median);
    expectStrictPositiveBand(afterAssess.totalDamageEur);
  });

  it('enforces honest uncertainty bands with zero false point precision and tracks peak hazards accurately', () => {
    const arena = makeArena(16, 16, 2);
    arena.landuseId.fill(VEG_TYPES.CROPLAND);
    arena.vegType.fill(VEG_TYPES.CROPLAND);
    const bsys = createBuildingSystem(arena, [
      { id: 1, occupancy: 'residential', stories: 2, footprintCells: [[6, 6], [7, 6]] },
      { id: 2, occupancy: 'commercial', stories: 1, footprintCells: [[12, 12]] },
    ]);
    const tracker = createDamageHazardTracker(arena);

    const dryAssess = assessFloodDamage(arena, bsys, tracker);
    expect(dryAssess.totalDamageEur).toEqual({ low: 0, median: 0, high: 0 });
    expect(dryAssess.affectedBuildingCount).toBe(0);

    // Step 1 peak flood followed by Step 2 receding flood: retains peak depth while accumulating duration
    const cAdj = cellIndex(16, 5, 6);
    const cField = cellIndex(16, 2, 2);
    arena.h[cAdj] = 1.4; arena.qx[cAdj] = 2.8; arena.h[cField] = 0.9;
    recordDamageHazardStep(arena, tracker, 1800, bsys);
    arena.h[cAdj] = 0.4; arena.qx[cAdj] = 0.2; arena.h[cField] = 0.3;
    recordDamageHazardStep(arena, tracker, 1800, bsys);

    expect(tracker.maxDepthM[cAdj]).toBeCloseTo(1.4, 5);
    expect(tracker.inundationSec[cAdj]).toBeCloseTo(3600, 5);
    expect(tracker.buildingInundationSec.get(1)).toBeCloseTo(3600, 5);
    expect(tracker.buildingInundationSec.get(2)).toBeUndefined();

    const wetAssess = assessFloodDamage(arena, bsys, tracker);
    expect(wetAssess.affectedBuildingCount).toBe(1);
    expect(wetAssess.byOccupancy.residential.affectedCount).toBe(1);
    expect(wetAssess.byOccupancy.commercial.affectedCount).toBe(0);
    expect(wetAssess.byLanduse.cropland.floodedAreaM2).toBe(8);
    expectStrictPositiveBand(wetAssess.buildingDamageEur);
    expectStrictPositiveBand(wetAssess.landuseDamageEur);
    expectStrictPositiveBand(wetAssess.totalDamageEur);

    // No bare scalar monetary damage field (no false point precision)
    expect(Object.keys(wetAssess)).not.toContain('totalDamage');
    expect(Object.keys(wetAssess)).not.toContain('damageEur');
    for (const b of wetAssess.buildings) {
      expect(typeof b.damageEur).toBe('object');
      expect(typeof b.damageRatio).toBe('object');
      if (b.damageEur.median > 0) expectStrictPositiveBand(b.damageEur);
    }

    const lowFrac = 1 - wetAssess.totalDamageEur.low / wetAssess.totalDamageEur.median;
    const highFrac = wetAssess.totalDamageEur.high / wetAssess.totalDamageEur.median - 1;
    expect(lowFrac).toBeGreaterThanOrEqual(0.25 - 1e-6);
    expect(lowFrac).toBeLessThanOrEqual(0.4 + 1e-6);
    expect(highFrac).toBeGreaterThanOrEqual(0.25 - 1e-6);
    expect(highFrac).toBeLessThanOrEqual(0.4 + 1e-6);

    resetDamageHazardTracker(tracker);
    expect(tracker.maxDepthM[cAdj]).toBe(0);
    expect(tracker.buildingInundationSec.size).toBe(0);
  });

  it('links avoided damage directly to evaluateDefenceBenefitCost for ROI, BCR, and viability states', () => {
    const arena = makeArena(16, 16, 2);
    const sys = createDefenceSystem(arena, { horizonYears: 30, discountRate: 0.03 });
    applyDefence(arena, sys, {
      id: 'wall-roi', kind: 'floodwall', heightAboveBedM: 2.0,
      faces: [{ axis: 'x', x: 6, y: 4 }, { axis: 'x', x: 6, y: 5 }, { axis: 'x', x: 6, y: 6 }],
    });
    const ledger = computeDefenceBudgetLedger(sys);

    // 1. Clearly viable (BCR low >= 1)
    const viable = evaluateDefenceDamageRoi({
      ledger,
      baselineDamage: { low: 150000, median: 200000, high: 260000 },
      defendedDamage: { low: 15000, median: 20000, high: 26000 },
    });
    expect(viable.benefitCost).toEqual(evaluateDefenceBenefitCost(ledger, viable.avoidedDamageEur, true));
    expect(viable.economicallyViable).toBe('yes');
    expect(viable.roi.low).toBeCloseTo(viable.benefitCost.benefitCostRatio.low - 1, 6);
    expect(viable.roi.median).toBeCloseTo(viable.benefitCost.benefitCostRatio.median - 1, 6);
    expect(viable.roi.high).toBeCloseTo(viable.benefitCost.benefitCostRatio.high - 1, 6);
    expectOrderedBand(viable.avoidedDamageEur);
    expectOrderedBand(viable.roi);
    expectOrderedBand(viable.damageReductionFraction);

    // 2. Borderline uncertain (band straddles BCR = 1.0)
    const cost = ledger.totalNpvCostEur;
    const uncertain = evaluateDefenceDamageRoi({
      ledger,
      baselineDamage: { low: cost * 0.75, median: cost, high: cost * 1.3 },
      defendedDamage: { low: 0, median: 0, high: 0 },
    });
    expect(uncertain.economicallyViable).toBe('uncertain');
    expect(uncertain.benefitCost.benefitCostRatio.low).toBeLessThan(1);
    expect(uncertain.benefitCost.benefitCostRatio.high).toBeGreaterThan(1);

    // 3. Uneconomic (BCR high < 1) & negative disbenefit ordering invariant
    const poor = evaluateDefenceDamageRoi({
      ledger,
      baselineDamage: { low: 4000, median: 6000, high: 8000 },
      defendedDamage: { low: 3000, median: 4500, high: 6000 },
    });
    expect(poor.economicallyViable).toBe('no');
    const disbenefit = computeAvoidedDamageBand(
      { low: 7500, median: 10000, high: 12500 },
      { low: 15000, median: 20000, high: 25000 },
    );
    expect(disbenefit.median).toBeLessThan(0);
    expectOrderedBand(disbenefit);
  });

  it('quantifies avoided damage & ROI end-to-end across unprotected vs. floodwall SimEngine runs', () => {
    const runTown = (withWall: boolean) => {
      const arena = makeArena(32, 16, 2);
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 32; x++) arena.z[cellIndex(32, x, y)] = 10 - x * 0.05;
      }
      for (let y = 3; y < 13; y++) {
        for (let x = 1; x < 6; x++) arena.h[cellIndex(32, x, y)] = 0.9;
      }
      const dsys = createDefenceSystem(arena, { horizonYears: 30, discountRate: 0.03 });
      if (withWall) {
        applyDefence(arena, dsys, {
          id: 'town-wall', kind: 'floodwall', heightAboveBedM: 2.0,
          faces: Array.from({ length: 16 }, (_, y) => ({ axis: 'x' as const, x: 14, y })),
        });
      }
      const tracker = createDamageHazardTracker(arena);
      const engine = new SimEngine({
        arena,
        boundaries: [
          { side: 'N', rangeStart: 0, rangeEnd: 31, type: 'wall' },
          { side: 'S', rangeStart: 0, rangeEnd: 31, type: 'wall' },
          { side: 'W', rangeStart: 0, rangeEnd: 15, type: 'wall' },
          { side: 'E', rangeStart: 0, rangeEnd: 15, type: 'wall' },
        ],
        gauges: [],
        hyetograph: { segments: [{ durationSec: 300, intensityMmPerHr: 0, tempC: 15 }] },
        season: 'summer',
        backend: new CpuTsBackend(),
        buildings: [
          { id: 1, occupancy: 'residential', stories: 2, footprintCells: [[16, 6], [17, 6], [16, 7], [17, 7]] },
          { id: 2, occupancy: 'commercial', stories: 2, footprintCells: [[16, 9], [17, 9], [16, 10], [17, 10]] },
        ],
        enableSubsurface: false, enableLateralFlow: false, enableEt: false,
      });

      for (let s = 0; s < 55; s++) {
        const res = engine.step(0.25);
        recordDamageHazardStep(arena, tracker, res.dtUsedSec, engine.getBuildings());
      }
      expect(Math.abs(engine.getTelemetry().massBalance.relativeError)).toBeLessThan(1e-6);
      return {
        assessment: assessFloodDamage(arena, engine.getBuildings(), tracker),
        ledger: computeDefenceBudgetLedger(dsys),
      };
    };

    const baseline = runTown(false);
    const defended = runTown(true);
    expect(baseline.assessment.affectedBuildingCount).toBe(2);
    expect(defended.assessment.affectedBuildingCount).toBe(0);

    const roiSummary = evaluateDefenceDamageRoi({
      ledger: defended.ledger,
      baselineDamage: baseline.assessment,
      defendedDamage: defended.assessment,
    });
    expectStrictPositiveBand(roiSummary.avoidedDamageEur);
    expect(roiSummary.benefitCost.benefitCostRatio.median).toBeGreaterThan(0);
    expectOrderedBand(roiSummary.benefitCost.benefitCostRatio);
  });

  it('rejects invalid inputs and mismatched tracker dimensions with RangeError', () => {
    expect(() => evaluateBuildingDamage({ id: 1, occupancy: 'residential', footprintAreaM2: -10, maxDepthM: 1 })).toThrow(RangeError);
    expect(() => evaluateBuildingDamage({ id: 1, occupancy: 'residential', footprintAreaM2: 50, stories: 0, maxDepthM: 1 })).toThrow(RangeError);
    expect(() => evaluateBuildingDamage({ id: 1, occupancy: 'residential', footprintAreaM2: 50, maxDepthM: Number.NaN })).toThrow(RangeError);
    expect(() => evaluateBuildingDamage({ id: 1, occupancy: 'residential', footprintAreaM2: 50, maxDepthM: 1, cellarFillFraction: 1.2 })).toThrow(RangeError);
    expect(() => evaluateLanduseDamage({ vegType: 99 as never, areaM2: 10, maxDepthM: 1 })).toThrow(RangeError);

    const a16 = makeArena(16, 16, 2);
    const a32 = makeArena(32, 16, 2);
    const tracker = createDamageHazardTracker(a16);
    expect(() => recordDamageHazardStep(a32, tracker, 1)).toThrow(RangeError);
    expect(() => assessFloodDamage(a32, null, tracker)).toThrow(RangeError);
  });
});
