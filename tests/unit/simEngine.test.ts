import { describe, expect, it } from 'vitest';
import { type BoundarySpec } from '../../src/core/engine/computeBackend';
import { SimEngine } from '../../src/core/engine/simEngine';
import { createUniformStorm, type StormHyetograph } from '../../src/core/hydro/hyetograph';
import {
  MASS_BALANCE_TOLERANCE,
  computeThroughputMassError,
  createMassBalanceLedgerFromArena,
  isMassConserved,
  reconcileArenaMassBalance,
} from '../../src/core/hydro/massBalance';
import { cellIndex, createGridConfig, createSimStateArena, layerIndex } from '../../src/core/state/arena';
import {
  DEFAULT_SOIL_PROFILES,
  SOIL_MATERIALS,
  SOIL_MATERIAL_IDS,
  applySoilProfileToArena,
  type SoilLayerTemplate,
} from '../../src/core/state/soilProfiles';
import { VEG_TYPES } from '../../src/core/state/vegetationSpecs';
import { createSubsurfaceCarryState, stepInfiltration } from '../../src/core/subsurface/infiltration';
import { stepLateralFlow } from '../../src/core/subsurface/lateralFlow';
import { CpuTsBackend } from '../../src/core/swe/stepSwe';
import { stepEvapotranspiration } from '../../src/core/vegetation/evapotranspiration';
import { applyVegetationToArena, computeVegetationRootFactor } from '../../src/core/vegetation/interception';

describe('SimEngine & Core Physics Regressions (Review #1 + #2)', () => {
  it('P0-1: dry fast-forward never swallows rising inflow hydrographs or rising fixed_stage tides', () => {
    // 1) Dry 64x16 channel with inflow starting at Q(0) = 0 -> linear ramp to 10 m^3/s at 600s -> hold to 1200s
    const cfg = createGridConfig({ nx: 64, ny: 16, dx: 2, nLayers: 5 });
    const arena = createSimStateArena(cfg);
    arena.manningN.fill(0.03);
    const inflowBc: BoundarySpec[] = [
      {
        side: 'W',
        rangeStart: 0,
        rangeEnd: 15,
        type: 'inflow',
        series: [{ tSec: 0, value: 0 }, { tSec: 600, value: 10 }, { tSec: 1200, value: 10 }],
      },
      { side: 'E', rangeStart: 0, rangeEnd: 15, type: 'open' },
    ];
    const engine = new SimEngine({
      arena,
      boundaries: inflowBc,
      enableSubsurface: false,
      enableVegetation: false,
      enableEt: false,
      dryFastForwardDtSec: 300,
    });
    engine.advance(1200);
    const mb = engine.getTelemetry().massBalance;
    // Analytical integral = 0.5 * 600 * 10 + 600 * 10 = 9000 m^3 (within 0.5%, vs -8.3% before P0-1 fix)
    expect(mb.cumInflowM3).toBeGreaterThan(8950);
    expect(mb.cumInflowM3).toBeLessThan(9050);
    expect(isMassConserved(mb, MASS_BALANCE_TOLERANCE)).toBe(true);

    // 2) Delayed rising fixed_stage tide: FF during [0, 300] while eta < z, wakes up on [300, 600]
    const tideArena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 }));
    tideArena.z.fill(1.0);
    const tideBc: BoundarySpec[] = [
      {
        side: 'W',
        rangeStart: 0,
        rangeEnd: 15,
        type: 'fixed_stage',
        series: [{ tSec: 0, value: 0.5 }, { tSec: 300, value: 0.5 }, { tSec: 600, value: 2.0 }],
      },
    ];
    const tideEngine = new SimEngine({
      arena: tideArena,
      boundaries: tideBc,
      enableSubsurface: false,
      enableVegetation: false,
      enableEt: false,
      dryFastForwardDtSec: 300,
    });
    const firstStep = tideEngine.step(300);
    expect(firstStep.dryFastForward).toBe(true);
    expect(firstStep.dtUsedSec).toBeCloseTo(300, 9);

    tideEngine.advance(300);
    const tideMb = tideEngine.getTelemetry().massBalance;
    expect(tideMb.cumInflowM3).toBeGreaterThan(200);
    expect(isMassConserved(tideMb, MASS_BALANCE_TOLERANCE)).toBe(true);
  });

  it('P1-1: infiltration and surface evaporation preserve flow velocity u = q/h without artificial acceleration', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 }));
    const sandCol: SoilLayerTemplate[] = Array.from({ length: 5 }, () => ({
      materialId: SOIL_MATERIAL_IDS.SAND,
      thicknessM: 0.3,
      initialSaturation: 0.3,
    }));
    applySoilProfileToArena(arena, sandCol);
    const h0 = 0.0015;
    arena.h[0] = h0;
    arena.qx[0] = h0 * 1.0; // u = 1.0 m/s
    arena.qy[0] = h0 * -0.5; // v = -0.5 m/s
    const carry = createSubsurfaceCarryState(arena);

    stepInfiltration(arena, 2.0, { carry });
    const hAfterInf = arena.h[0]!;
    expect(hAfterInf).toBeGreaterThan(0);
    expect(hAfterInf).toBeLessThan(h0 * 0.9);
    expect(arena.qx[0]! / hAfterInf).toBeCloseTo(1.0, 5);
    expect(arena.qy[0]! / hAfterInf).toBeCloseTo(-0.5, 5);

    // Partial surface evaporation preserves velocity; complete drying zeros qx/qy
    const hBeforeEt = arena.h[0]!;
    stepEvapotranspiration(arena, 3600, 28, 'summer', { subsurfaceCarry: carry });
    const hAfterEt = arena.h[0]!;
    expect(hAfterEt).toBeGreaterThan(0);
    expect(hAfterEt).toBeLessThan(hBeforeEt);
    expect(arena.qx[0]! / hAfterEt).toBeCloseTo(1.0, 5);
    expect(arena.qy[0]! / hAfterEt).toBeCloseTo(-0.5, 5);

    stepEvapotranspiration(arena, 86400, 32, 'summer', { subsurfaceCarry: carry });
    expect(arena.h[0]).toBe(0);
    expect(arena.qx[0]).toBe(0);
    expect(arena.qy[0]).toBe(0);
  });

  it('P1-2: infiltration scales root macropore boost by vegetation type (bare < grass < forest at same age)', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 }));
    const loamCol: SoilLayerTemplate[] = Array.from({ length: 5 }, () => ({
      materialId: SOIL_MATERIAL_IDS.LOAM,
      thicknessM: 0.3,
      initialSaturation: 0.4,
    }));
    applySoilProfileToArena(arena, loamCol);

    // Identical age = 10 years, different vegTypes: 0=bare (scale 0), 1=grass (0.35), 2=forest (1.0)
    arena.vegType[0] = VEG_TYPES.BARE;
    arena.vegAge[0] = 10;
    arena.vegType[1] = VEG_TYPES.GRASS;
    arena.vegAge[1] = 10;
    arena.vegType[2] = VEG_TYPES.DECIDUOUS_FOREST;
    arena.vegAge[2] = 10;
    arena.h[0] = 0.05;
    arena.h[1] = 0.05;
    arena.h[2] = 0.05;

    const ledger = createMassBalanceLedgerFromArena(arena);
    stepInfiltration(arena, 10, { ledger });

    const bareInf = arena.cumInfil[0]!;
    const grassInf = arena.cumInfil[1]!;
    const forestInf = arena.cumInfil[2]!;
    const expectedGrassRatio = computeVegetationRootFactor(VEG_TYPES.GRASS, 10);
    const expectedForestRatio = computeVegetationRootFactor(VEG_TYPES.DECIDUOUS_FOREST, 10);

    expect(grassInf / bareInf).toBeCloseTo(expectedGrassRatio, 2);
    expect(forestInf / bareInf).toBeCloseTo(expectedForestRatio, 2);
    expect(grassInf).toBeLessThan(forestInf * 0.7);
    expect(isMassConserved(ledger)).toBe(true);
  });

  it('P1-3: lateral Darcy stays CFL-stable and oscillation-free beyond 64-substep chunks (1x3600s vs 60x60s)', () => {
    const setupGravelSlope = () => {
      const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 1, nLayers: 5 }));
      const col: SoilLayerTemplate[] = Array.from({ length: 5 }, () => ({
        materialId: SOIL_MATERIAL_IDS.GRAVEL,
        thicknessM: 1.5,
      }));
      applySoilProfileToArena(arena, col);
      arena.z.fill(10);
      const phi = SOIL_MATERIALS[SOIL_MATERIAL_IDS.GRAVEL]!.porosity;
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 8; x++) {
          arena.layerTheta[layerIndex(arena.cellCount, 4, cellIndex(16, x, y))] = phi;
        }
      }
      return arena;
    };

    const arenaBig = setupGravelSlope();
    const arenaRef = setupGravelSlope();
    const carryBig = createSubsurfaceCarryState(arenaBig);
    const carryRef = createSubsurfaceCarryState(arenaRef);
    const ledgerBig = createMassBalanceLedgerFromArena(arenaBig);

    const resBig = stepLateralFlow(arenaBig, 3600, {
      carry: carryBig,
      ledger: ledgerBig,
      params: { horizontalAnisotropy: 10, maxSubsteps: 64 },
    });
    for (let s = 0; s < 60; s++) {
      stepLateralFlow(arenaRef, 60, {
        carry: carryRef,
        params: { horizontalAnisotropy: 10, maxSubsteps: 64 },
      });
    }

    expect(resBig.substepsUsed).toBeGreaterThan(64);
    expect(isMassConserved(ledgerBig)).toBe(true);
    let prevTheta = Number.POSITIVE_INFINITY;
    let maxDiff = 0;
    for (let x = 0; x < 16; x++) {
      const idx = layerIndex(arenaBig.cellCount, 4, cellIndex(16, x, 8));
      const tBig = arenaBig.layerTheta[idx]!;
      const tRef = arenaRef.layerTheta[idx]!;
      expect(tBig).toBeLessThanOrEqual(prevTheta + 1e-6); // Strictly monotone (no checkerboard)
      prevTheta = tBig;
      maxDiff = Math.max(maxDiff, Math.abs(tBig - tRef));
    }
    expect(maxDiff).toBeLessThan(1e-3);
  });

  it('P1-4: SimEngine with CpuTsBackend shares Kahan carries and reports exact outflow telemetry', () => {
    const buildCatchment = () => {
      const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 4, nLayers: 6 }));
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) arena.z[cellIndex(16, x, y)] = 10 + 0.03 * (15 - x) * 4;
      }
      applySoilProfileToArena(arena, DEFAULT_SOIL_PROFILES.clayHillslope!.layers);
      applyVegetationToArena(arena, VEG_TYPES.GRASS, 5, 'summer');
      return arena;
    };

    const storm = createUniformStorm(600, 60, 20);
    const bcs: BoundarySpec[] = [{ side: 'E', rangeStart: 0, rangeEnd: 15, type: 'open' }];
    const internalEngine = new SimEngine({ arena: buildCatchment(), boundaries: bcs, hyetograph: storm });
    const backend = new CpuTsBackend();
    const backendEngine = new SimEngine({ arena: buildCatchment(), boundaries: bcs, hyetograph: storm, backend });

    internalEngine.advance(900);
    backendEngine.advance(900);

    const telInt = internalEngine.getTelemetry();
    const telBack = backendEngine.getTelemetry();
    expect(telBack.totalOutflowM3s).toBeGreaterThan(0);
    expect(telBack.totalOutflowM3s).toBeCloseTo(telInt.totalOutflowM3s, 6);
    expect(telBack.massBalance.cumOutflowM3).toBeCloseTo(telInt.massBalance.cumOutflowM3, 6);
    expect(telBack.massBalance.relativeError).toBeLessThan(MASS_BALANCE_TOLERANCE);
    expect(computeThroughputMassError(telBack.massBalance)).toBeLessThan(MASS_BALANCE_TOLERANCE);
    expect(backend.getLastStepDetails().clampedNegativeDepthM3).toBe(0);
    backendEngine.dispose();
  });

  it('P1-5: open transmissive boundary preserves Lake-at-Rest while passing outward flow; free_outfall drains still water', () => {
    const cfg = createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 });
    const openBcs: BoundarySpec[] = [
      { side: 'W', rangeStart: 0, rangeEnd: 15, type: 'open' },
      { side: 'E', rangeStart: 0, rangeEnd: 15, type: 'open' },
      { side: 'N', rangeStart: 0, rangeEnd: 15, type: 'open' },
      { side: 'S', rangeStart: 0, rangeEnd: 15, type: 'open' },
    ];

    // 1) Quiescent lake with 4 open transmissive boundaries stays completely at rest
    const lake = createSimStateArena(cfg);
    lake.h.fill(1.0);
    const lakeLedger = createMassBalanceLedgerFromArena(lake);
    const lakeBackend = new CpuTsBackend({ ledger: lakeLedger });
    lakeBackend.init(lake, openBcs);
    for (let s = 0; s < 50; s++) {
      const res = lakeBackend.stepSwe(lake, 0.25);
      expect(res.maxVel).toBeLessThan(1e-6);
    }
    reconcileArenaMassBalance(lakeLedger, lake);
    expect(lakeLedger.cumOutflowM3).toBe(0);
    expect(lake.h[cellIndex(16, 15, 8)]!).toBeCloseTo(1.0, 6);
    expect(isMassConserved(lakeLedger)).toBe(true);

    // 2) Flowing water exits smoothly across open boundary
    const flow = createSimStateArena(cfg);
    flow.h.fill(0.5);
    flow.qx.fill(0.5); // u = 1.0 m/s East
    const flowLedger = createMassBalanceLedgerFromArena(flow);
    const flowBackend = new CpuTsBackend({ ledger: flowLedger });
    flowBackend.init(flow, [{ side: 'E', rangeStart: 0, rangeEnd: 15, type: 'open' }]);
    for (let s = 0; s < 20; s++) flowBackend.stepSwe(flow, 0.25);
    reconcileArenaMassBalance(flowLedger, flow);
    expect(flowLedger.cumOutflowM3).toBeGreaterThan(5);
    expect(isMassConserved(flowLedger)).toBe(true);

    // 3) free_outfall drains still water as a critical-depth overfall
    const drop = createSimStateArena(cfg);
    drop.h.fill(1.0);
    const dropLedger = createMassBalanceLedgerFromArena(drop);
    const dropBackend = new CpuTsBackend({ ledger: dropLedger });
    dropBackend.init(drop, [{ side: 'E', rangeStart: 0, rangeEnd: 15, type: 'free_outfall' }]);
    for (let s = 0; s < 20; s++) dropBackend.stepSwe(drop, 0.25);
    reconcileArenaMassBalance(dropLedger, drop);
    expect(dropLedger.cumOutflowM3).toBeGreaterThan(20);
    expect(isMassConserved(dropLedger)).toBe(true);
  });

  it('Validation §2 Positivity/NaN guard & P2-1/P2-2: full SimEngine handles spikes, dry qx!=0, and FF transitions cleanly', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 6 }));
    applySoilProfileToArena(arena, DEFAULT_SOIL_PROFILES.alluvialValley!.layers);
    applyVegetationToArena(arena, VEG_TYPES.SHRUB, 4, 'summer');
    // Extreme initial conditions: tiny film h=1e-5 + stale non-zero momentum on a dry cell
    arena.h[0] = 1e-5;
    arena.qx[0] = 0.05;
    arena.h[1] = 0;
    arena.qx[1] = 2.0;

    const hyetograph: StormHyetograph = {
      segments: [
        { durationSec: 300, intensityMmPerHr: 0, tempC: 25 },
        { durationSec: 60, intensityMmPerHr: 300, tempC: 20 },
        { durationSec: 600, intensityMmPerHr: 0, tempC: 28 },
      ],
    };
    const engine = new SimEngine({
      arena,
      boundaries: [{ side: 'E', rangeStart: 0, rangeEnd: 15, type: 'free_outfall' }],
      gauges: [{ id: 'mid', labelKey: 'g.mid', cellsA: [8, 0], cellsB: [8, 15] }],
      hyetograph,
      dryFastForwardDtSec: 300,
    });
    engine.advance(960);

    for (let i = 0; i < arena.cellCount; i++) {
      expect(Number.isFinite(arena.h[i]) && arena.h[i]! >= 0).toBe(true);
      expect(Number.isFinite(arena.qx[i]) && Number.isFinite(arena.qy[i])).toBe(true);
      expect(Number.isFinite(arena.canopyStorage[i]) && arena.canopyStorage[i]! >= 0).toBe(true);
    }
    for (let idx = 0; idx < arena.layerTheta.length; idx++) {
      const th = arena.layerTheta[idx]!;
      const phi = arena.layerPorosity[idx]!;
      expect(Number.isFinite(th) && th >= 0 && th <= phi + 1e-6).toBe(true);
    }
    const mb = engine.getTelemetry().massBalance;
    expect(isMassConserved(mb, MASS_BALANCE_TOLERANCE)).toBe(true);
    expect(computeThroughputMassError(mb)).toBeLessThan(MASS_BALANCE_TOLERANCE);
  });
});
