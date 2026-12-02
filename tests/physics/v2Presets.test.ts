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
      if (def.kind === 'pump' || !def.faces) continue;
      applyDefence(
        arena,
        defenceSystem,
        {
          id: def.id,
          kind: def.kind,
          faces: def.faces.map((f) => ({ axis: f.axis, x: f.x, y: f.y, crestM: f.crestM })),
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
});
