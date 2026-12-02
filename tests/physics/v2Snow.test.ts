import { describe, expect, it } from 'vitest';
import { type BoundarySpec } from '../../src/core/engine/computeBackend';
import { SimEngine } from '../../src/core/engine/simEngine';
import { type GaugeStationSpec } from '../../src/core/hydro/gauges';
import { createUniformStorm, mmPerHrToMs, type StormHyetograph } from '../../src/core/hydro/hyetograph';
import {
  MASS_BALANCE_TOLERANCE,
  computeArenaStorage,
  computeThroughputMassError,
  createMassBalanceLedgerFromArena,
  isMassConserved,
} from '../../src/core/hydro/massBalance';
import { cellIndex, createGridConfig, createSimStateArena } from '../../src/core/state/arena';
import { DEFAULT_SOIL_PROFILES, applySoilProfileToArena } from '../../src/core/state/soilProfiles';
import { countActiveTiles } from '../../src/core/state/tileMask';
import { createSubsurfaceCarryState } from '../../src/core/subsurface/infiltration';
import { CpuTsBackend } from '../../src/core/swe/stepSwe';
import {
  DEFAULT_LAPSE_RATE_C_PER_M,
  DEFAULT_ROS_MELT_COEFF_PER_C,
  DEFAULT_ROS_RAIN_HALF_SAT_MM_HR,
  DEFAULT_SNOW_PARAMS,
  computeCellTempC,
  computePotentialMeltDepthM,
  computeSnowfallFraction,
  createSnowCarryState,
  ddfMmPerDayToMPerSec,
  resolveSnowParams,
  stepSnow,
} from '../../src/core/v2/snow';
import { VEG_TYPES, applyVegetationToArena } from '../../src/core/vegetation/interception';

function expectStrictSnowConservation(engine: SimEngine): void {
  const mb = engine.getTelemetry().massBalance;
  expect(isMassConserved(mb, MASS_BALANCE_TOLERANCE)).toBe(true);
  expect(computeThroughputMassError(mb)).toBeLessThan(MASS_BALANCE_TOLERANCE);
}

describe('Gate 4/5 (v2): Snowpack Lapse Accumulation, Rain-on-Snow Melt & Complete Melt Conservation', () => {
  it('accumulates snowfall on cold peaks while warm valley cells receive liquid rainfall runoff', () => {
    // Verify analytical lapse, snow partition, and degree-day + ROS equations directly.
    expect(computeCellTempC(1000, 5.0)).toBeCloseTo(5.0 - DEFAULT_LAPSE_RATE_C_PER_M * 1000, 10);
    expect(computeCellTempC(1200, 5.0)).toBeCloseTo(-2.8, 10);
    expect(computeCellTempC(100, 5.0)).toBeCloseTo(4.35, 10);
    expect(computeSnowfallFraction(-0.1)).toBe(1);
    expect(computeSnowfallFraction(0)).toBe(1);
    expect(computeSnowfallFraction(0.1)).toBe(0);
    const rainFactor50 = 50 / (50 + DEFAULT_ROS_RAIN_HALF_SAT_MM_HR);
    expect(computePotentialMeltDepthM(10, 0.05, 3600)).toBeCloseTo(
      DEFAULT_SNOW_PARAMS.ddfMPerSecC * 10 * 3600 +
        DEFAULT_ROS_MELT_COEFF_PER_C * 0.05 * 10 +
        DEFAULT_SNOW_PARAMS.rosTurbulentDdfMPerSecC * rainFactor50 * 10 * 3600,
      12,
    );

    const cfg = createGridConfig({ nx: 32, ny: 16, dx: 4, nLayers: 5 });
    const arena = createSimStateArena(cfg);
    const { nx, ny, dx } = cfg;
    const refTempC = 5.0; // Freezing level z_0 = 5.0 / 0.0065 ≈ 769.23 m

    // Linear alpine slope: West peak at 1200 m -> East valley floor at 100 m.
    let expectedColdCells = 0;
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const elev = 1200 - (x / (nx - 1)) * 1100;
        arena.z[cellIndex(nx, x, y)] = elev;
        if (computeCellTempC(elev, refTempC) <= 0) expectedColdCells++;
      }
    }
    expect(expectedColdCells).toBeGreaterThan(0);
    expect(expectedColdCells).toBeLessThan(arena.cellCount);

    const boundaries: BoundarySpec[] = [{ side: 'E', rangeStart: 0, rangeEnd: ny - 1, type: 'open' }];
    const outlet: GaugeStationSpec = { id: 'valley', labelKey: 'gauge.valley', cellsA: [nx - 2, 0], cellsB: [nx - 2, ny - 1] };

    // 36 mm/hr for 600 s = 0.006 m total precipitation depth.
    const engine = new SimEngine({
      arena, boundaries, gauges: [outlet],
      hyetograph: createUniformStorm(600, 36, refTempC),
      enableSubsurface: false, enableVegetation: false, enableEt: false, enableSnow: true,
    });
    engine.advance(600);

    const expectedDepthM = 0.006;
    const cellArea = dx * dx;
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const idx = cellIndex(nx, x, y);
        const isCold = computeCellTempC(arena.z[idx]!, refTempC) <= 0;
        if (isCold) {
          expect(arena.snowSwe[idx]).toBeCloseTo(expectedDepthM, 5);
          expect(arena.h[idx]).toBe(0);
        } else {
          expect(arena.snowSwe[idx]).toBe(0);
        }
      }
    }

    const diag = engine.getHydroDiagnostics();
    const expectedSnowVolM3 = expectedColdCells * expectedDepthM * cellArea;
    expect(diag.cumSnowfallM3).toBeCloseTo(expectedSnowVolM3, 4);
    expect(diag.storage.snowM3).toBeCloseTo(expectedSnowVolM3, 4);
    expect(diag.cumSnowmeltM3).toBe(0);
    expect(engine.getGaugeStats()[0]!.cumVolumeM3).toBeGreaterThan(10);
    expectStrictSnowConservation(engine);
  });

  it('Rain-on-Snow generates strictly higher runoff volume & peak Q than bare-ground rain and exceeds dry degree-day melt', () => {
    const cfg = createGridConfig({ nx: 32, ny: 16, dx: 4, nLayers: 6 });
    const { nx, ny, dx } = cfg;
    const warmStorm: StormHyetograph = {
      segments: [
        { durationSec: 1800, intensityMmPerHr: 60, tempC: 12 }, // 30 mm warm rain
        { durationSec: 1200, intensityMmPerHr: 0, tempC: 12 },  // warm recession
      ],
    };
    const dryWarm: StormHyetograph = { segments: [{ durationSec: 3000, intensityMmPerHr: 0, tempC: 12 }] };
    const boundaries: BoundarySpec[] = [{ side: 'E', rangeStart: 0, rangeEnd: ny - 1, type: 'open' }];
    const outlet: GaugeStationSpec = { id: 'outlet', labelKey: 'gauge.outlet', cellsA: [nx - 2, 0], cellsB: [nx - 2, ny - 1] };

    const runScenario = (initialSweM: number, hyetograph: StormHyetograph) => {
      const arena = createSimStateArena(cfg);
      for (let y = 0; y < ny; y++) {
        for (let x = 0; x < nx; x++) {
          arena.z[cellIndex(nx, x, y)] = 10 + 0.025 * (nx - 1 - x) * dx;
        }
      }
      applySoilProfileToArena(arena, DEFAULT_SOIL_PROFILES.clayHillslope!.layers);
      applyVegetationToArena(arena, VEG_TYPES.GRASS, 3, 'spring');
      arena.snowSwe.fill(initialSweM);
      const engine = new SimEngine({
        arena, boundaries, gauges: [outlet], hyetograph, season: 'spring',
        enableEt: false, enableSnow: true,
      });
      engine.advance(3000);
      expectStrictSnowConservation(engine);
      return { stats: engine.getGaugeStats()[0]!, diag: engine.getHydroDiagnostics() };
    };

    const rainOnSnow = runScenario(0.15, warmStorm);
    const bareRain = runScenario(0, warmStorm);
    const drySnowMelt = runScenario(0.15, dryWarm);

    // 1) Rain-on-Snow runoff strictly exceeds equal-depth rain on snow-free bare ground.
    expect(rainOnSnow.stats.cumVolumeM3).toBeGreaterThan(bareRain.stats.cumVolumeM3 * 1.1);
    expect(rainOnSnow.stats.peakDischargeM3s).toBeGreaterThan(bareRain.stats.peakDischargeM3s * 1.05);
    expect(rainOnSnow.diag.massBalance.cumOutflowM3).toBeGreaterThan(bareRain.diag.massBalance.cumOutflowM3 * 1.1);

    // 2) Rain-on-Snow melts strictly more snow than pure dry degree-day melt at the same temperature.
    expect(rainOnSnow.diag.cumSnowmeltM3).toBeGreaterThan(drySnowMelt.diag.cumSnowmeltM3 * 1.5);
    expect(bareRain.diag.cumSnowmeltM3).toBe(0);
  });

  it('executes complete snowmelt to snowSwe === 0 with 16x16 active-tile wakeup, FF safety, and < 1e-6 conservation', () => {
    const cfg = createGridConfig({ nx: 32, ny: 16, dx: 4, nLayers: 5 });
    const arena = createSimStateArena(cfg);
    const { nx, ny, dx } = cfg;
    // Gently sloping valley with initial 8 mm snowpack restricted to the western half (tiles x=0).
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const idx = cellIndex(nx, x, y);
        arena.z[idx] = 20 + 0.02 * (nx - 1 - x) * dx;
        if (x < 16) arena.snowSwe[idx] = 0.008;
      }
    }
    const initialSnowM3 = computeArenaStorage(arena).snowM3;
    expect(initialSnowM3).toBeCloseTo(16 * 16 * Math.fround(0.008) * dx * dx, 6);

    const hyetograph: StormHyetograph = {
      segments: [
        { durationSec: 600, intensityMmPerHr: 0, tempC: -6 },  // Frozen dry phase (FF allowed)
        { durationSec: 4200, intensityMmPerHr: 0, tempC: 16 }, // Warm dry thaw to complete melt
      ],
    };
    const engine = new SimEngine({
      arena,
      boundaries: [{ side: 'E', rangeStart: 0, rangeEnd: ny - 1, type: 'open' }],
      gauges: [{ id: 'out', labelKey: 'g.out', cellsA: [nx - 2, 0], cellsB: [nx - 2, ny - 1] }],
      hyetograph,
      enableSubsurface: false, enableVegetation: false, enableEt: false, enableSnow: true,
      dryFastForwardDtSec: 300,
      // High DDF so 8 mm SWE melts completely within 4200 s (~70 min) at ~15.8°C.
      snowParams: { ddfMPerSecC: ddfMmPerDayToMPerSec(14.0) },
    });

    // Phase 1: Freezing cold dry steps fast-forward without melting or waking tiles.
    const coldStep = engine.step(300);
    expect(coldStep.dryFastForward).toBe(true);
    expect(coldStep.dtUsedSec).toBeCloseTo(300, 9);
    expect(countActiveTiles(arena.activeTiles)).toBe(0);
    engine.advance(300);
    expect(engine.getHydroDiagnostics().cumSnowmeltM3).toBe(0);

    // Phase 2: Warm thaw immediately disables dry fast-forward, wakes 16x16 tiles, and routes meltwater.
    const firstWarmStep = engine.step(300);
    expect(firstWarmStep.dryFastForward).toBe(false);
    expect(countActiveTiles(arena.activeTiles)).toBeGreaterThan(0);

    // Advance through the rest of the thaw until complete meltout.
    engine.advance(4200 - firstWarmStep.dtUsedSec);

    for (let i = 0; i < arena.cellCount; i++) {
      expect(arena.snowSwe[i]).toBe(0);
      expect(Number.isFinite(arena.h[i]) && arena.h[i]! >= 0).toBe(true);
    }
    const diag = engine.getHydroDiagnostics();
    expect(diag.storage.snowM3).toBe(0);
    expect(diag.cumSnowmeltM3).toBeCloseTo(initialSnowM3, 5);
    expect(engine.getGaugeStats()[0]!.cumVolumeM3).toBeGreaterThan(initialSnowM3 * 0.5);
    expectStrictSnowConservation(engine);
  });

  it('preserves Float64 mass < 1e-6 over 2000 tiny Kahan trickle steps, full coupled CpuTsBackend, and invalid params', () => {
    // 1) 2000-step Kahan trickle test: slow accumulation followed by slow partial + full melt.
    const trickleArena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 }));
    const subCarry = createSubsurfaceCarryState(trickleArena);
    const snowCarry = createSnowCarryState(trickleArena);
    const ledger = createMassBalanceLedgerFromArena(trickleArena);

    const snowRateMs = mmPerHrToMs(7.2); // 2e-6 m/s -> 1e-6 m per 0.5 s step
    for (let s = 0; s < 1000; s++) {
      stepSnow(trickleArena, snowRateMs, 0.5, -4, {
        ledger, subsurfaceCarry: subCarry, snowCarry, reconcileLedger: false,
      });
    }
    const expectedAccumM3 = snowRateMs * 0.5 * 1000 * trickleArena.cellCount * 4;
    expect(computeArenaStorage(trickleArena).snowM3).toBeCloseTo(expectedAccumM3, 5);

    // 1000 tiny melt steps (~1.16e-7 m per 0.5 s step at 5°C).
    for (let s = 0; s < 1000; s++) {
      stepSnow(trickleArena, 0, 0.5, 5, {
        ledger, subsurfaceCarry: subCarry, snowCarry, reconcileLedger: false,
      });
    }
    stepSnow(trickleArena, 0, 0.5, 5, {
      ledger, subsurfaceCarry: subCarry, snowCarry, reconcileLedger: true,
    });
    expect(isMassConserved(ledger, MASS_BALANCE_TOLERANCE)).toBe(true);
    expect(computeThroughputMassError(ledger)).toBeLessThan(MASS_BALANCE_TOLERANCE);

    // 2) Full coupled SimEngine with CpuTsBackend, 6-layer soil, forest canopy interception, ET & alpine lapse.
    const coupledCfg = createGridConfig({ nx: 32, ny: 16, dx: 4, nLayers: 6 });
    const coupledArena = createSimStateArena(coupledCfg);
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 32; x++) {
        const idx = cellIndex(32, x, y);
        coupledArena.z[idx] = 1100 - (x / 31) * 1000;
        coupledArena.snowSwe[idx] = x < 20 ? 0.08 : 0;
      }
    }
    applySoilProfileToArena(coupledArena, DEFAULT_SOIL_PROFILES.alluvialValley!.layers);
    applyVegetationToArena(coupledArena, VEG_TYPES.DECIDUOUS_FOREST, 25, 'spring');
    const backend = new CpuTsBackend();
    const coupledEngine = new SimEngine({
      arena: coupledArena,
      boundaries: [{ side: 'E', rangeStart: 0, rangeEnd: 15, type: 'open' }],
      hyetograph: {
        segments: [
          { durationSec: 600, intensityMmPerHr: 40, tempC: 4 },  // Snow on peaks, rain-on-snow mid-slope
          { durationSec: 600, intensityMmPerHr: 30, tempC: 10 }, // Full warm rain-on-snow
        ],
      },
      season: 'spring', backend, enableSnow: true,
    });
    coupledEngine.advance(1200);
    const cDiag = coupledEngine.getHydroDiagnostics();
    expect(cDiag.cumSnowfallM3).toBeGreaterThan(0);
    expect(cDiag.cumSnowmeltM3).toBeGreaterThan(0);
    expect(cDiag.cumInterceptionM3).toBeGreaterThan(0);
    expectStrictSnowConservation(coupledEngine);
    coupledEngine.dispose();

    // 3) Parameter & input validation guards.
    expect(() => resolveSnowParams({ lapseRateCPerM: -0.001 })).toThrow(RangeError);
    expect(() => resolveSnowParams({ ddfMPerSecC: -1 })).toThrow(RangeError);
    expect(() => resolveSnowParams({ rosMeltCoeffPerC: Number.NaN })).toThrow(RangeError);
    expect(() => stepSnow(trickleArena, -1, 1, 5)).toThrow(RangeError);
    expect(() => stepSnow(trickleArena, 0, -1, 5)).toThrow(RangeError);
    expect(() => stepSnow(trickleArena, 0, 1, Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});
