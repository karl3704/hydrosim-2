import { describe, expect, it } from 'vitest';
import { type BoundarySpec } from '../../src/core/engine/computeBackend';
import { SimEngine } from '../../src/core/engine/simEngine';
import { type GaugeStationSpec } from '../../src/core/hydro/gauges';
import {
  compileHyetograph, createTriangularStorm, createUniformStorm,
  integrateHyetographInterval, type StormHyetograph,
} from '../../src/core/hydro/hyetograph';
import {
  MASS_BALANCE_TOLERANCE, computeThroughputMassError, isMassConserved, type MassBalanceLedger,
} from '../../src/core/hydro/massBalance';
import { cellIndex, createGridConfig, createSimStateArena, layerIndex } from '../../src/core/state/arena';
import {
  DEFAULT_SOIL_PROFILES, SOIL_MATERIAL_IDS, applySoilProfileToArena, type SoilLayerTemplate,
} from '../../src/core/state/soilProfiles';
import { initializeWaterTable } from '../../src/core/subsurface/waterTableInit';
import { computePotentialEt0Ms } from '../../src/core/vegetation/evapotranspiration';
import { VEG_TYPES, applyVegetationToArena, computeEffectiveLai } from '../../src/core/vegetation/interception';

function buildValleyDem(nx: number, ny: number, dx: number, slopeX: number, valleySlopeY: number): Float32Array {
  const z = new Float32Array(nx * ny);
  const cy = (ny - 1) / 2;
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      z[cellIndex(nx, x, y)] = 10 + slopeX * (nx - 1 - x) * dx + valleySlopeY * Math.abs(y - cy) * dx;
    }
  }
  return z;
}

function eastOpenBoundary(ny: number): BoundarySpec[] {
  return [{ side: 'E', rangeStart: 0, rangeEnd: ny - 1, type: 'open' }];
}

function outletGauge(nx: number, ny: number): GaugeStationSpec {
  return { id: 'outlet', labelKey: 'gauge.outlet', cellsA: [nx - 2, 0], cellsB: [nx - 2, ny - 1] };
}

function meanLayerTheta(arena: ReturnType<typeof createSimStateArena>, layers: readonly number[]): number {
  let sum = 0;
  let count = 0;
  for (const k of layers) {
    const start = k * arena.cellCount;
    for (let i = 0; i < arena.cellCount; i++) {
      sum += arena.layerTheta[start + i] ?? 0;
      count++;
    }
  }
  return count > 0 ? sum / count : 0;
}

function expectStrictHydroMassConservation(mb: MassBalanceLedger): void {
  expect(isMassConserved(mb, MASS_BALANCE_TOLERANCE)).toBe(true);
  expect(computeThroughputMassError(mb)).toBeLessThan(MASS_BALANCE_TOLERANCE);
}

describe('Gate 4: Hydrological Process Benchmarks (Vegetation, ET, Multi-Rate SimEngine)', () => {
  it('validates seasonal LAI phenology, analytical hyetograph integration, and Hargreaves/PT ET0 rates', () => {
    const decSummer = computeEffectiveLai(VEG_TYPES.DECIDUOUS_FOREST, 30, 'summer');
    const decSpring = computeEffectiveLai(VEG_TYPES.DECIDUOUS_FOREST, 30, 'spring');
    const decAutumn = computeEffectiveLai(VEG_TYPES.DECIDUOUS_FOREST, 30, 'autumn');
    const decWinter = computeEffectiveLai(VEG_TYPES.DECIDUOUS_FOREST, 30, 'winter');
    const conWinter = computeEffectiveLai(VEG_TYPES.CONIFEROUS_FOREST, 30, 'winter');

    expect(decSummer).toBeGreaterThan(decSpring);
    expect(decSpring).toBeGreaterThan(decAutumn);
    expect(decAutumn).toBeGreaterThan(decWinter);
    expect(conWinter).toBeGreaterThan(decWinter * 3);

    const storm: StormHyetograph = {
      segments: [
        { durationSec: 600, intensityMmPerHr: 36, tempC: 20 },
        { durationSec: 300, intensityMmPerHr: 72, tempC: 18 },
        { durationSec: 900, intensityMmPerHr: 0, tempC: 24 },
      ],
    };
    const compiled = compileHyetograph(storm);
    const full = integrateHyetographInterval(compiled, 0, 1800);
    expect(full.rainDepthM).toBeCloseTo(0.012, 10); // 6 mm + 6 mm = 12 mm

    // Fine vs coarse sub-interval integration must sum identically across segment boundaries
    let sumSplit = 0;
    for (let t = 0; t < 1800; t += 137) {
      sumSplit += integrateHyetographInterval(compiled, t, Math.min(1800, t + 137)).rainDepthM;
    }
    expect(sumSplit).toBeCloseTo(full.rainDepthM, 12);

    const etHargSummerMmDay = computePotentialEt0Ms(24, 'summer', { method: 'hargreaves' }) * 86400 * 1000;
    const etPtSummerMmDay = computePotentialEt0Ms(24, 'summer', { method: 'priestley-taylor' }) * 86400 * 1000;
    const etHargWinterMmDay = computePotentialEt0Ms(4, 'winter', { method: 'hargreaves' }) * 86400 * 1000;
    expect(etHargSummerMmDay).toBeGreaterThan(3.5);
    expect(etHargSummerMmDay).toBeLessThan(8.0);
    expect(etPtSummerMmDay).toBeGreaterThan(3.0);
    expect(etPtSummerMmDay).toBeLessThan(8.0);
    expect(etHargWinterMmDay).toBeGreaterThan(0.1);
    expect(etHargWinterMmDay).toBeLessThan(1.5);
    expect(computePotentialEt0Ms(-2, 'winter')).toBe(0);
  });

  it('Hortonian infiltration-excess: bone-dry crusted topsoil generates immediate runoff vs. uncrusted control', () => {
    const dryCrustProfile: SoilLayerTemplate[] = [
      { materialId: SOIL_MATERIAL_IDS.LOAMY_SAND, thicknessM: 0.2, initialSaturation: 0.01 },
      { materialId: SOIL_MATERIAL_IDS.LOAMY_SAND, thicknessM: 0.3, initialSaturation: 0.1 },
      { materialId: SOIL_MATERIAL_IDS.SANDY_LOAM, thicknessM: 0.4, initialSaturation: 0.2 },
      { materialId: SOIL_MATERIAL_IDS.CLAY_LOAM, thicknessM: 0.6, initialSaturation: 0.2 },
      { materialId: SOIL_MATERIAL_IDS.FRACTURED_ROCK, thicknessM: 1.0, initialSaturation: 0.2 },
      { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 2.0, initialSaturation: 0.2 },
    ];
    const runHortonian = (minCrustFactor: number) => {
      const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 4, nLayers: 6 }));
      arena.z.set(buildValleyDem(16, 16, 4, 0.025, 0.01));
      applySoilProfileToArena(arena, dryCrustProfile);
      applyVegetationToArena(arena, VEG_TYPES.BARE, 0, 'summer');
      const engine = new SimEngine({
        arena, boundaries: eastOpenBoundary(16), gauges: [outletGauge(16, 16)],
        hyetograph: createUniformStorm(600, 90, 25), season: 'summer', enableEt: false,
        infiltrationParams: { minCrustFactor },
      });
      engine.advance(600);
      const stormEndInfilM3 = engine.getHydroDiagnostics().cumInfiltrationM3;
      engine.advance(300);
      let maxDeepSatRatio = 0;
      for (let k = 3; k < 6; k++) {
        for (let i = 0; i < arena.cellCount; i++) {
          const idx = layerIndex(arena.cellCount, k, i);
          maxDeepSatRatio = Math.max(maxDeepSatRatio, (arena.layerTheta[idx] ?? 0) / (arena.layerPorosity[idx] ?? 1));
        }
      }
      return { stats: engine.getGaugeStats()[0]!, diag: engine.getHydroDiagnostics(), stormEndInfilM3, maxDeepSatRatio };
    };

    const crusted = runHortonian(0.15);
    const uncrusted = runHortonian(1.0);

    expect(crusted.stats.peakDischargeM3s).toBeGreaterThan(0.02);
    expect(crusted.stats.cumVolumeM3).toBeGreaterThan(5);
    expect(crusted.stats.peakDischargeM3s).toBeGreaterThan(uncrusted.stats.peakDischargeM3s * 3);
    expect(crusted.stats.cumVolumeM3).toBeGreaterThan(uncrusted.stats.cumVolumeM3 * 3);
    expect(crusted.stormEndInfilM3).toBeLessThan(uncrusted.stormEndInfilM3 * 0.7);
    expect(crusted.diag.cumInfiltrationM3).toBeLessThan(uncrusted.diag.cumInfiltrationM3 * 0.85);
    expect(crusted.maxDeepSatRatio).toBeLessThan(0.6);
    expectStrictHydroMassConservation(crusted.diag.massBalance);
    expectStrictHydroMassConservation(uncrusted.diag.massBalance);
  });

  it('Dunne saturation-excess: pre-saturated permeable valley generates overland flow under mild rain (I << Ks)', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 4, nLayers: 6 }));
    arena.z.set(buildValleyDem(16, 16, 4, 0.015, 0.03));
    const permeableValley: SoilLayerTemplate[] = [
      { materialId: SOIL_MATERIAL_IDS.SAND, thicknessM: 0.15, initialSaturation: 1.0 },
      { materialId: SOIL_MATERIAL_IDS.SAND, thicknessM: 0.35, initialSaturation: 1.0 },
      { materialId: SOIL_MATERIAL_IDS.SAND, thicknessM: 0.5, initialSaturation: 1.0 },
      { materialId: SOIL_MATERIAL_IDS.GRAVEL, thicknessM: 0.8, initialSaturation: 1.0 },
      { materialId: SOIL_MATERIAL_IDS.FRACTURED_ROCK, thicknessM: 1.0, initialSaturation: 1.0 },
      { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 2.0, initialSaturation: 1.0 },
    ];
    applySoilProfileToArena(arena, permeableValley);
    applyVegetationToArena(arena, VEG_TYPES.GRASS, 2, 'spring');

    // Mild 12 mm/hr rain (~3.33e-6 m/s) is ~10x smaller than sand Ks (3.27e-5 m/s = 117.7 mm/hr)
    const engine = new SimEngine({
      arena,
      boundaries: eastOpenBoundary(16),
      gauges: [outletGauge(16, 16)],
      hyetograph: createUniformStorm(1200, 12, 16),
      season: 'spring',
      enableEt: false,
      lateralFlowParams: { horizontalAnisotropy: 3.0 },
    });
    engine.advance(1500);

    const stats = engine.getGaugeStats()[0]!;
    const diag = engine.getHydroDiagnostics();
    expect(stats.peakDischargeM3s).toBeGreaterThan(0.005);
    expect(stats.cumVolumeM3).toBeGreaterThan(2);
    expect(diag.cumExfiltrationM3).toBeGreaterThan(0);
    expectStrictHydroMassConservation(diag.massBalance);
  });

  it('Throughflow & Baseflow recession: incised channel sustains positive discharge after storm ceases', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 4, nLayers: 6 }));
    arena.z.set(buildValleyDem(16, 16, 4, 0.015, 0.06));
    const aquiferProfile: SoilLayerTemplate[] = [
      { materialId: SOIL_MATERIAL_IDS.SAND, thicknessM: 0.25 },
      { materialId: SOIL_MATERIAL_IDS.GRAVEL, thicknessM: 0.45 },
      { materialId: SOIL_MATERIAL_IDS.GRAVEL, thicknessM: 0.8 },
      { materialId: SOIL_MATERIAL_IDS.GRAVEL, thicknessM: 1.0 },
      { materialId: SOIL_MATERIAL_IDS.FRACTURED_ROCK, thicknessM: 1.0 },
      { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 2.0 },
    ];
    applySoilProfileToArena(arena, aquiferProfile);
    applyVegetationToArena(arena, VEG_TYPES.GRASS, 3, 'spring');
    initializeWaterTable(arena, { enabled: true, depthBelowSurfaceM: 0.6 }, { smoothingLengthM: 14, spinUpSteps: 3, spinUpDtSec: 15 });

    const engine = new SimEngine({
      arena,
      boundaries: eastOpenBoundary(16),
      gauges: [outletGauge(16, 16)],
      hyetograph: createUniformStorm(300, 30, 15),
      season: 'spring',
      enableEt: false,
      dtSlowSec: 15,
      lateralFlowParams: { horizontalAnisotropy: 5.0 },
    });
    engine.advance(600);
    const exfilBeforeRecession = engine.getHydroDiagnostics().cumExfiltrationM3;

    // Pure dry recession window (t = 600..1500s): no rain, sustained baseflow feeding incised channel
    engine.advance(900);
    const diag = engine.getHydroDiagnostics();
    const reading = engine.getTelemetry().gauges[0]!;

    expect(diag.cumExfiltrationM3 - exfilBeforeRecession).toBeGreaterThan(0.5);
    expect(reading.dischargeM3s).toBeGreaterThan(0);
    expectStrictHydroMassConservation(diag.massBalance);
  });

  it('Forest vs. Urban hydrograph: mature forest gives longer lag time, lower peak Q, and higher retention', () => {
    const storm = createTriangularStorm(1800, 130, 0.35, 12, 22);
    const forestSoil: SoilLayerTemplate[] = [
      { materialId: SOIL_MATERIAL_IDS.LOAM, thicknessM: 0.08, initialSaturation: 0.65 },
      { materialId: SOIL_MATERIAL_IDS.LOAM, thicknessM: 0.15, initialSaturation: 0.65 },
      { materialId: SOIL_MATERIAL_IDS.CLAY_LOAM, thicknessM: 0.4, initialSaturation: 0.65 },
      { materialId: SOIL_MATERIAL_IDS.CLAY, thicknessM: 0.6, initialSaturation: 0.65 },
      { materialId: SOIL_MATERIAL_IDS.FRACTURED_ROCK, thicknessM: 1.0, initialSaturation: 0.6 },
      { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 2.0, initialSaturation: 0.5 },
    ];
    const urbanSoil: SoilLayerTemplate[] = DEFAULT_SOIL_PROFILES.urbanCatchment!.layers.map((l) => ({
      ...l,
      initialSaturation: 0.65,
    }));

    const runCatchment = (mode: 'forest' | 'urban') => {
      const arena = createSimStateArena(createGridConfig({ nx: 32, ny: 16, dx: 4, nLayers: 6 }));
      arena.z.set(buildValleyDem(32, 16, 4, 0.025, 0.025));
      if (mode === 'forest') {
        applySoilProfileToArena(arena, forestSoil);
        applyVegetationToArena(arena, VEG_TYPES.DECIDUOUS_FOREST, 35, 'summer');
      } else {
        applySoilProfileToArena(arena, urbanSoil);
        applyVegetationToArena(arena, VEG_TYPES.URBAN, 0, 'summer');
      }
      const engine = new SimEngine({
        arena,
        boundaries: eastOpenBoundary(16),
        gauges: [outletGauge(32, 16)],
        hyetograph: storm,
        season: 'summer',
        enableEt: false,
      });
      engine.advance(3000);
      return { stats: engine.getGaugeStats()[0]!, diag: engine.getHydroDiagnostics() };
    };

    const forest = runCatchment('forest');
    const urban = runCatchment('urban');

    expect(urban.stats.peakDischargeM3s).toBeGreaterThan(0.15);
    expect(forest.stats.peakDischargeM3s).toBeGreaterThan(0.02);
    expect(forest.stats.peakDischargeM3s).toBeLessThan(urban.stats.peakDischargeM3s * 0.65);
    expect(forest.stats.timeToPeakSec).toBeGreaterThan(urban.stats.timeToPeakSec + 60);
    expect(forest.diag.cumInterceptionM3).toBeGreaterThan(urban.diag.cumInterceptionM3 * 10);
    expect(forest.diag.cumInfiltrationM3).toBeGreaterThan(urban.diag.cumInfiltrationM3 * 5);
    expectStrictHydroMassConservation(forest.diag.massBalance);
    expectStrictHydroMassConservation(urban.diag.massBalance);
  });

  it('Multi-day ET drying: 3-day dry interval lowers rootzone moisture and reduces Storm #2 peak Q vs. no-ET control', () => {
    const storm1Sec = 1200;
    const dry3DaysSec = 3 * 86400;
    const storm2Sec = 600;
    const recessionSec = 600;
    const multiStorm: StormHyetograph = {
      segments: [
        { durationSec: storm1Sec, intensityMmPerHr: 60, tempC: 22 },
        { durationSec: dry3DaysSec, intensityMmPerHr: 0, tempC: 26 },
        { durationSec: storm2Sec, intensityMmPerHr: 75, tempC: 22 },
      ],
    };

    const profile: SoilLayerTemplate[] = [
      { materialId: SOIL_MATERIAL_IDS.LOAM, thicknessM: 0.1, initialSaturation: 0.7 },
      { materialId: SOIL_MATERIAL_IDS.LOAM, thicknessM: 0.15, initialSaturation: 0.7 },
      { materialId: SOIL_MATERIAL_IDS.CLAY_LOAM, thicknessM: 0.25, initialSaturation: 0.7 },
      { materialId: SOIL_MATERIAL_IDS.CLAY_LOAM, thicknessM: 0.35, initialSaturation: 0.7 },
      { materialId: SOIL_MATERIAL_IDS.CLAY, thicknessM: 0.8, initialSaturation: 0.75 },
      { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 1.5, initialSaturation: 0.5 },
    ];

    const runMultiDay = (enableEt: boolean) => {
      const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 4, nLayers: 6 }));
      arena.z.set(buildValleyDem(16, 16, 4, 0.03, 0.02));
      applySoilProfileToArena(arena, profile);
      applyVegetationToArena(arena, VEG_TYPES.DECIDUOUS_FOREST, 20, 'summer');
      const engine = new SimEngine({
        arena,
        boundaries: [{ side: 'E', rangeStart: 0, rangeEnd: 15, type: 'free_outfall' }],
        gauges: [outletGauge(16, 16)],
        hyetograph: multiStorm,
        season: 'summer',
        enableEt,
        dryFastForwardDtSec: 600,
      });

      // Storm #1 + 3-day dry interval
      engine.advance(storm1Sec + dry3DaysSec);
      const preStorm2RootTheta = meanLayerTheta(arena, [0, 1, 2, 3]);
      const preStorm2CanopyM3 = engine.getHydroDiagnostics().storage.canopyM3;

      // Measure Storm #2 hydrograph cleanly
      engine.resetGaugeStats();
      engine.advance(storm2Sec + recessionSec);
      return {
        preStorm2RootTheta,
        preStorm2CanopyM3,
        storm2Stats: engine.getGaugeStats()[0]!,
        diag: engine.getHydroDiagnostics(),
      };
    };

    const withEt = runMultiDay(true);
    const noEt = runMultiDay(false);

    expect(withEt.diag.massBalance.cumEtM3).toBeGreaterThan(20);
    expect(noEt.diag.massBalance.cumEtM3).toBe(0);
    expect(withEt.preStorm2CanopyM3).toBeLessThan(1e-6);
    expect(noEt.preStorm2CanopyM3).toBeGreaterThan(5);
    expect(withEt.preStorm2RootTheta).toBeLessThan(noEt.preStorm2RootTheta - 0.015);
    expect(noEt.storm2Stats.peakDischargeM3s).toBeGreaterThan(0.02);
    expect(withEt.storm2Stats.peakDischargeM3s).toBeLessThan(noEt.storm2Stats.peakDischargeM3s * 0.85);
    expect(withEt.storm2Stats.cumVolumeM3).toBeLessThan(noEt.storm2Stats.cumVolumeM3);
    expectStrictHydroMassConservation(withEt.diag.massBalance);
    expectStrictHydroMassConservation(noEt.diag.massBalance);
  });
});
