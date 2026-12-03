import { describe, expect, it } from 'vitest';
import { SimEngine } from '../../src/core/engine/simEngine';
import { computeThroughputMassError } from '../../src/core/hydro/massBalance';
import { CpuTsBackend } from '../../src/core/swe/stepSwe';
import {
  assessFloodDamage,
  createDamageHazardTracker,
  evaluateDefenceDamageRoi,
  recordDamageHazardStep,
} from '../../src/core/v2/damage';
import { applyDefence, computeDefenceBudgetLedger, createDefenceSystem } from '../../src/core/v2/defences';
import { hydrateScenarioToArena } from '../../src/io/scenarioCodec';
import { createPresetScenario } from '../../src/presets/presetRegistry';

function runFloodplainTownCase(withDefences: boolean, durationSec: number) {
  const scenario = createPresetScenario('floodplain-town', { nx: 32, ny: 32, dx: 6 });
  const { arena } = hydrateScenarioToArena(scenario);
  const defenceSystem = createDefenceSystem(arena);

  if (withDefences) {
    for (const def of scenario.v2Data!.defences) {
      if ((def.kind !== 'floodwall' && def.kind !== 'levee' && def.kind !== 'mobile_barrier') || !def.faces) continue;
      applyDefence(
        arena,
        defenceSystem,
        {
          id: def.id,
          kind: def.kind,
          faces: def.faces.map((f) => ({ axis: f.axis, x: f.x, y: f.y, ...(f.crestM !== undefined ? { crestM: f.crestM } : {}) })),
        },
        scenario.season,
      );
    }
  }

  const engine = new SimEngine({
    arena,
    boundaries: scenario.boundaries,
    gauges: scenario.gauges,
    hyetograph: scenario.hyetograph,
    season: scenario.season,
    buildings: scenario.v2Data!.buildings,
    ...(scenario.v2Data?.snowRefElevationM !== undefined
      ? { snowParams: { refElevationM: scenario.v2Data.snowRefElevationM } }
      : {}),
    backend: new CpuTsBackend(),
    syncVegetationOnInit: false,
  });
  const tracker = createDamageHazardTracker(arena);

  while (engine.getSimTimeSec() < durationSec - 1e-9) {
    const res = engine.step(Math.min(5, durationSec - engine.getSimTimeSec()));
    recordDamageHazardStep(arena, tracker, res.dtUsedSec, engine.getBuildings());
  }

  const damage = assessFloodDamage(arena, engine.getBuildings(), tracker);
  const ledger = computeDefenceBudgetLedger(defenceSystem);
  const telemetry = engine.getTelemetry();
  engine.dispose();
  return { damage, ledger, telemetry };
}

function runAlpineCase(overrideSnowInitMm?: number) {
  const base = createPresetScenario('alpine-rain-on-snow', { nx: 32, ny: 32, dx: 6 });
  const scenario =
    overrideSnowInitMm !== undefined
      ? { ...base, v2Data: { ...base.v2Data!, snowInitMm: overrideSnowInitMm } }
      : base;
  const { arena } = hydrateScenarioToArena(scenario);

  let peakCellIdx = 0;
  let maxZ = -Infinity;
  for (let i = 0; i < arena.cellCount; i++) {
    if (arena.z[i]! > maxZ) {
      maxZ = arena.z[i]!;
      peakCellIdx = i;
    }
  }

  const engine = new SimEngine({
    arena,
    boundaries: scenario.boundaries,
    gauges: scenario.gauges,
    hyetograph: scenario.hyetograph,
    season: scenario.season,
    buildings: scenario.v2Data!.buildings,
    ...(scenario.v2Data?.snowRefElevationM !== undefined
      ? { snowParams: { refElevationM: scenario.v2Data.snowRefElevationM } }
      : {}),
    backend: new CpuTsBackend(),
    syncVegetationOnInit: false,
  });

  // Phase 1: cool front (0..600 s) -> high peaks freeze & accumulate snow while lower valley melts
  engine.advance(600);
  const phase1Diag = engine.getHydroDiagnostics();
  const peakSweAfterPhase1 = arena.snowSwe[peakCellIdx]!;

  // Phase 2: warm Föhn Rain-on-Snow surge (600..1500 s)
  engine.advance(900);
  const finalDiag = engine.getHydroDiagnostics();
  const outletStats = engine.getGaugeStats().find((g) => g.id === 'gauge_alpine_valley')!;
  engine.dispose();
  return { phase1Diag, peakSweAfterPhase1, finalDiag, outletStats };
}

describe('v2 Preset Physics Regressions (Floodplain Town & Alpine Rain-on-Snow)', () => {
  it('Floodplain Town: levee + mobile barrier cut EU-JRC damage with honest [low, median, high] bands & positive ROI', () => {
    const undefended = runFloodplainTownCase(false, 900);
    const defended = runFloodplainTownCase(true, 900);

    // Strict mass conservation on both runs (< 1e-6 relative & throughput)
    expect(undefended.telemetry.massBalance.relativeError).toBeLessThan(1e-6);
    expect(defended.telemetry.massBalance.relativeError).toBeLessThan(1e-6);
    expect(computeThroughputMassError(undefended.telemetry.massBalance)).toBeLessThan(1e-6);
    expect(computeThroughputMassError(defended.telemetry.massBalance)).toBeLessThan(1e-6);

    // Undefended town suffers substantial multi-building flood damage with strict uncertainty band ordering
    expect(undefended.damage.affectedBuildingCount).toBeGreaterThanOrEqual(4);
    expect(undefended.damage.totalDamageEur.low).toBeGreaterThan(0);
    expect(undefended.damage.totalDamageEur.low).toBeLessThan(undefended.damage.totalDamageEur.median);
    expect(undefended.damage.totalDamageEur.median).toBeLessThan(undefended.damage.totalDamageEur.high);

    // Existing town levee + mobile barrier drastically reduce damage & yield positive ROI/BCR
    expect(defended.ledger.totalCapexEur).toBeGreaterThan(0);
    expect(defended.ledger.totalNpvCostEur).toBeGreaterThan(0);
    expect(defended.damage.totalDamageEur.median).toBeLessThan(undefended.damage.totalDamageEur.median * 0.7);

    const roi = evaluateDefenceDamageRoi({
      ledger: defended.ledger,
      baselineDamage: undefended.damage,
      defendedDamage: defended.damage,
    });
    expect(roi.avoidedDamageEur.low).toBeGreaterThan(0);
    expect(roi.benefitCost.benefitCostRatio.median).toBeGreaterThan(1.0);
    expect(roi.economicallyViable).not.toBe('no');
  });

  it('Alpine Rain-on-Snow: elevation lapse splits peak snowfall vs. valley melt and warm RoS amplifies runoff', () => {
    const ros = runAlpineCase(140);
    const bare = runAlpineCase(0);

    // Strict mass conservation on both runs (< 1e-6)
    expect(ros.finalDiag.massBalance.relativeError).toBeLessThan(1e-6);
    expect(bare.finalDiag.massBalance.relativeError).toBeLessThan(1e-6);
    expect(computeThroughputMassError(ros.finalDiag.massBalance)).toBeLessThan(1e-6);
    expect(computeThroughputMassError(bare.finalDiag.massBalance)).toBeLessThan(1e-6);

    // Phase 1 elevation lapse simultaneously builds snow on cold peaks (> 140 mm) and melts snow in valley
    expect(ros.phase1Diag.cumSnowfallM3).toBeGreaterThan(0);
    expect(ros.phase1Diag.cumSnowmeltM3).toBeGreaterThan(0);
    expect(ros.peakSweAfterPhase1).toBeGreaterThan(0.14);

    // Phase 2 warm Rain-on-Snow surge releases large meltwater & amplifies valley outlet discharge vs. bare ground
    expect(ros.finalDiag.cumSnowmeltM3).toBeGreaterThan(ros.phase1Diag.cumSnowmeltM3 * 5);
    expect(ros.outletStats.cumVolumeM3).toBeGreaterThan(bare.outletStats.cumVolumeM3);
    expect(ros.outletStats.peakDischargeM3s).toBeGreaterThan(bare.outletStats.peakDischargeM3s);
  });

  it('P1-7: verifies Alpine 256² flat terrace geometry (zero wet footprints) and true storm RoS peak (>= +15%)', { timeout: 60_000 }, () => {
    const alpine256 = createPresetScenario('alpine-rain-on-snow');
    const { arena: a256 } = hydrateScenarioToArena(alpine256);
    for (const b of alpine256.v2Data!.buildings) {
      let minZ = Infinity; let maxZ = -Infinity;
      for (const [x, y] of b.footprintCells) {
        const idx = y * a256.config.nx + x;
        const zVal = a256.z[idx]!;
        if (zVal < minZ) minZ = zVal;
        if (zVal > maxZ) maxZ = zVal;
        expect(a256.h[idx]).toBe(0);
      }
      expect(maxZ - minZ).toBeLessThan(0.5);
    }

    const runAlpineFull = (snowMm: number) => {
      const base = createPresetScenario('alpine-rain-on-snow', { nx: 48, ny: 48, dx: 10.67 });
      const scen = { ...base, v2Data: { ...base.v2Data!, snowInitMm: snowMm } };
      const { arena } = hydrateScenarioToArena(scen);
      const engine = new SimEngine({
        arena, boundaries: scen.boundaries, gauges: scen.gauges, hyetograph: scen.hyetograph,
        season: scen.season, buildings: scen.v2Data!.buildings,
        snowParams: { refElevationM: scen.v2Data!.snowRefElevationM ?? 0 },
        backend: new CpuTsBackend(), syncVegetationOnInit: false,
      });
      engine.advance(3600);
      const stats = engine.getGaugeStats().find((g) => g.id === 'gauge_alpine_valley')!;
      const mb = engine.getTelemetry().massBalance;
      engine.dispose();
      return { stats, mb };
    };
    const alpineRos = runAlpineFull(140);
    const alpineBare = runAlpineFull(0);
    expect(alpineRos.mb.relativeError).toBeLessThan(1e-6);
    expect(alpineRos.stats.timeToPeakSec).toBeGreaterThan(600);
    expect(alpineRos.stats.peakDischargeM3s).toBeGreaterThan(alpineBare.stats.peakDischargeM3s * 1.15);
  });

  it('P1-8 & P2-15: verifies Floodplain Town closed levee (< 0.15 m residential depth, >= 70% damage cut) & 128²/256² footprint parity', { timeout: 60_000 }, () => {
    const town256 = createPresetScenario('floodplain-town', { nx: 256, ny: 256, dx: 2 });
    const town128 = createPresetScenario('floodplain-town', { nx: 128, ny: 128, dx: 4 });
    const area256 = town256.v2Data!.buildings.reduce((s, b) => s + b.footprintCells.length * 4, 0);
    const area128 = town128.v2Data!.buildings.reduce((s, b) => s + b.footprintCells.length * 16, 0);
    expect(Math.abs(area128 - area256) / area256).toBeLessThan(0.05);

    const runTownRes = (withDef: boolean) => {
      const scen = createPresetScenario('floodplain-town', { nx: 64, ny: 64, dx: 8 });
      const { arena } = hydrateScenarioToArena(scen);
      const dSys = createDefenceSystem(arena);
      if (withDef) {
        for (const def of scen.v2Data!.defences) {
          if ((def.kind === 'levee' || def.kind === 'mobile_barrier' || def.kind === 'floodwall') && def.faces) {
            applyDefence(arena, dSys, {
              id: def.id, kind: def.kind,
              faces: def.faces.map((f) => ({ axis: f.axis, x: f.x, y: f.y, ...(f.crestM !== undefined ? { crestM: f.crestM } : {}) })),
            }, scen.season);
          }
        }
      }
      const engine = new SimEngine({
        arena, boundaries: scen.boundaries, gauges: scen.gauges, hyetograph: scen.hyetograph,
        season: scen.season, buildings: scen.v2Data!.buildings, backend: new CpuTsBackend(), syncVegetationOnInit: false,
      });
      const tracker = createDamageHazardTracker(arena);
      while (engine.getSimTimeSec() < 2400 - 1e-9) {
        const step = engine.step(Math.min(5, 2400 - engine.getSimTimeSec()), { reconcileMassBalance: false });
        recordDamageHazardStep(arena, tracker, step.dtUsedSec, engine.getBuildings());
      }
      const dmg = assessFloodDamage(arena, engine.getBuildings(), tracker);
      const resMaxDepth = Math.max(
        0,
        ...dmg.buildings.filter((b) => b.occupancy === 'residential').map((b) => b.maxDepthM),
      );
      const mb = engine.getTelemetry().massBalance;
      engine.dispose();
      return { dmg, resMaxDepth, mb };
    };
    const townNoDef = runTownRes(false);
    const townWithDef = runTownRes(true);
    expect(townWithDef.mb.relativeError).toBeLessThan(1e-6);
    expect(townWithDef.resMaxDepth).toBeLessThan(0.15);
    expect(townWithDef.dmg.buildingDamageEur.median).toBeLessThan(townNoDef.dmg.buildingDamageEur.median * 0.3);
  });
});
