import { describe, expect, it } from 'vitest';
import { isValidSweStepResult, type BoundarySpec } from '../../src/core/engine/computeBackend';
import { compileBoundaries, evaluateTimeSeries } from '../../src/core/hydro/boundaries';
import {
  MASS_BALANCE_TOLERANCE,
  createMassBalanceLedgerFromArena,
  isMassConserved,
  reconcileArenaMassBalance,
} from '../../src/core/hydro/massBalance';
import {
  NO_BARRIER,
  barrierXIndex,
  barrierYIndex,
  cellIndex,
  createGridConfig,
  createSimStateArena,
} from '../../src/core/state/arena';
import {
  DEFAULT_CFL,
  applyManningFrictionActiveTiles,
  computeCflTimestep,
  computeManningDenominator,
} from '../../src/core/swe/friction';
import {
  GRAVITY,
  HALF_GRAVITY,
  H_EPS,
  computeAudusseHllFaceFlux,
  createFaceFluxOut,
  desingularizeVelocity,
} from '../../src/core/swe/hllFlux';
import { CpuTsBackend } from '../../src/core/swe/stepSwe';

describe('Audusse hydrostatic reconstruction & HLL flux kernel', () => {
  it('desingularizes velocity smoothly as h -> 0 and equals q/h for h >= h_eps', () => {
    expect(desingularizeVelocity(0, 1.5)).toBe(0);
    expect(desingularizeVelocity(-0.1, 1.5)).toBe(0);
    expect(desingularizeVelocity(0.5, 0)).toBe(0);
    expect(desingularizeVelocity(2.0, 3.0)).toBeCloseTo(1.5, 12);
    expect(desingularizeVelocity(H_EPS, H_EPS * 2)).toBeCloseTo(2.0, 12);

    const tinyU = desingularizeVelocity(1e-7, 1e-4);
    expect(Number.isFinite(tinyU)).toBe(true);
    expect(tinyU).toBeGreaterThan(0);
    expect(tinyU).toBeLessThan(1e-4 / 1e-7);
  });

  it('satisfies exact Lake-at-Rest and sub-grid barrier blocking/overtopping on single face', () => {
    const out = createFaceFluxOut();

    computeAudusseHllFaceFlux(0, 2.0, 0, 0, 1.2, 0.8, 0, 0, NO_BARRIER, out);
    expect(out.fh).toBe(0);
    expect(-out.fqn + out.srcL).toBeCloseTo(-HALF_GRAVITY * 4.0, 12);
    expect(out.fqn + out.srcR).toBeCloseTo(HALF_GRAVITY * 0.64, 12);

    computeAudusseHllFaceFlux(0, 1.0, 0, 0, 2.5, 0, 0, 0, NO_BARRIER, out);
    expect(out.fh).toBe(0);
    expect(-out.fqn + out.srcL).toBeCloseTo(-HALF_GRAVITY * 1.0, 12);
    expect(out.fqn + out.srcR).toBe(0);

    computeAudusseHllFaceFlux(0, 1.5, 0.8, 0, 0, 0, 0, 0, 2.0, out);
    expect(out.fh).toBe(0);
    expect(-out.fqn + out.srcL).toBeCloseTo(-HALF_GRAVITY * 2.25, 12);

    computeAudusseHllFaceFlux(0, 2.5, 0, 0, 0, 0, 0, 0, 2.0, out);
    expect(out.fh).toBeGreaterThan(0);
    expect(out.fqn).toBeGreaterThan(0);
  });
});

describe('Semi-implicit Manning friction & adaptive CFL timestep', () => {
  it('damps momentum monotonically without flow reversal or blow-up under extreme drag', () => {
    const denom = computeManningDenominator(1e-4, 0.5, -0.3, 5.0, 100);
    expect(denom).toBeGreaterThan(1);
    expect(Number.isFinite(denom)).toBe(true);

    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2 }));
    arena.activeTiles.fill(1);
    arena.h[0] = 0.01;
    arena.qx[0] = 0.4;
    arena.qy[0] = -0.2;
    arena.manningN[0] = 2.0;

    const maxVel = applyManningFrictionActiveTiles(arena, 10.0);
    expect(arena.qx[0]).toBeGreaterThan(0);
    expect(arena.qx[0]).toBeLessThan(0.4);
    expect(arena.qy[0]).toBeLessThan(0);
    expect(arena.qy[0]).toBeGreaterThan(-0.2);
    expect(Number.isFinite(maxVel)).toBe(true);

    arena.h[1] = 1.0;
    arena.qx[1] = 2.5;
    arena.manningN[1] = 0;
    applyManningFrictionActiveTiles(arena, 1.0);
    expect(arena.qx[1]).toBeCloseTo(2.5, 6);
  });

  it('computes CFL-bounded dt respecting wave speed and dtMax', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2 }));
    arena.activeTiles.fill(1);
    arena.h[10] = 1.0;
    arena.qx[10] = 2.0;
    const est = computeCflTimestep(arena, 10.0);
    expect(est.dt).toBeCloseTo((DEFAULT_CFL * 2) / (2.0 + Math.sqrt(GRAVITY)), 6);
    expect(est.maxVel).toBeCloseTo(2.0, 6);
    expect(computeCflTimestep(arena, 0.01).dt).toBe(0.01);
  });
});

describe('2D SWE solver: Lake-at-Rest, barriers, active tiles & boundaries', () => {
  it('preserves exact Lake-at-Rest (C-property) on steep slopes with an emergent island', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 32, ny: 32, dx: 2 }));
    const eta = 5.0;
    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 32; x++) {
        const idx = cellIndex(32, x, y);
        const r2 = (x - 16) * (x - 16) + (y - 16) * (y - 16);
        const bed = Math.fround(0.08 * x + 0.05 * y + 6.5 * Math.exp(-r2 / 24));
        arena.z[idx] = bed;
        arena.h[idx] = bed < eta ? Math.fround(eta - bed) : 0;
      }
    }

    const ledger = createMassBalanceLedgerFromArena(arena);
    const backend = new CpuTsBackend({ ledger });
    backend.init(arena, []);
    for (let s = 0; s < 30; s++) {
      const res = backend.stepSwe(arena, 0.5);
      expect(isValidSweStepResult(res, 0.5)).toBe(true);
      expect(res.maxVel).toBeLessThan(1e-6);
    }

    let maxEtaErr = 0;
    for (let i = 0; i < arena.cellCount; i++) {
      const hi = arena.h[i] ?? 0;
      if (hi > 0) maxEtaErr = Math.max(maxEtaErr, Math.abs((arena.z[i] ?? 0) + hi - eta));
    }
    expect(maxEtaErr).toBeLessThan(1e-5);
    reconcileArenaMassBalance(ledger, arena);
    expect(isMassConserved(ledger)).toBe(true);
  });

  it('blocks flow below sub-grid barrier crest and overtops conservatively above crest', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2 }));
    for (let y = 0; y < 16; y++) {
      arena.barrierX[barrierXIndex(16, 8, y)] = 2.0;
      for (let x = 0; x < 8; x++) arena.h[cellIndex(16, x, y)] = 1.5;
    }

    const ledgerA = createMassBalanceLedgerFromArena(arena);
    const backend = new CpuTsBackend({ ledger: ledgerA });
    backend.init(arena, []);
    for (let s = 0; s < 25; s++) backend.stepSwe(arena, 0.5);

    let maxEastH = 0;
    for (let y = 0; y < 16; y++) {
      for (let x = 8; x < 16; x++) maxEastH = Math.max(maxEastH, arena.h[cellIndex(16, x, y)] ?? 0);
    }
    expect(maxEastH).toBe(0);
    reconcileArenaMassBalance(ledgerA, arena);
    expect(isMassConserved(ledgerA)).toBe(true);

    // Raise West water above 2.0m crest; also add barrierY on East side
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 8; x++) arena.h[cellIndex(16, x, y)] = 2.6;
    }
    for (let x = 8; x < 16; x++) arena.barrierY[barrierYIndex(16, x, 8)] = 5.0;

    const ledgerB = createMassBalanceLedgerFromArena(arena);
    backend.attachMassLedger(ledgerB);
    for (let s = 0; s < 25; s++) backend.stepSwe(arena, 0.5);

    let eastSum = 0;
    for (let y = 0; y < 16; y++) {
      for (let x = 8; x < 16; x++) eastSum += arena.h[cellIndex(16, x, y)] ?? 0;
    }
    expect(eastSum).toBeGreaterThan(1.0);
    reconcileArenaMassBalance(ledgerB, arena);
    expect(ledgerB.relativeError).toBeLessThan(MASS_BALANCE_TOLERANCE);
  });

  it('produces bit-for-bit identical results between 16x16 active-tile skipping and full sweep', () => {
    const config = createGridConfig({ nx: 64, ny: 64, dx: 2 });
    const arenaTiled = createSimStateArena(config);
    const arenaFull = createSimStateArena(config);

    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 64; x++) {
        const idx = cellIndex(64, x, y);
        const bed = 0.02 * (63 - x) + 0.01 * y;
        arenaTiled.z[idx] = bed;
        arenaFull.z[idx] = bed;
      }
    }
    for (let y = 20; y < 26; y++) {
      for (let x = 20; x < 26; x++) {
        const idx = cellIndex(64, x, y);
        arenaTiled.h[idx] = 1.2;
        arenaFull.h[idx] = 1.2;
      }
    }

    const tiledBackend = new CpuTsBackend({ forceAllTiles: false });
    const fullBackend = new CpuTsBackend({ forceAllTiles: true });
    tiledBackend.init(arenaTiled, []);
    fullBackend.init(arenaFull, []);

    for (let s = 0; s < 20; s++) {
      const rTiled = tiledBackend.stepSwe(arenaTiled, 0.5);
      const rFull = fullBackend.stepSwe(arenaFull, 0.5);
      expect(rTiled.dtUsed).toBe(rFull.dtUsed);
      expect(rTiled.maxVel).toBe(rFull.maxVel);
      if (s === 0) {
        expect(tiledBackend.getLastStepDetails().activeTileCount).toBe(5);
        expect(fullBackend.getLastStepDetails().activeTileCount).toBe(16);
      }
    }

    expect(arenaTiled.h).toEqual(arenaFull.h);
    expect(arenaTiled.qx).toEqual(arenaFull.qx);
    expect(arenaTiled.qy).toEqual(arenaFull.qy);
  });

  it('couples inflow, open, wall, and fixed_stage boundaries with < 1e-6 mass error', () => {
    const channel = createSimStateArena(createGridConfig({ nx: 32, ny: 16, dx: 2 }));
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 32; x++) {
        channel.z[cellIndex(32, x, y)] = 1.6 - 0.05 * x + (y < 4 || y > 11 ? 2.0 : 0.0);
      }
    }
    const boundaries: BoundarySpec[] = [
      {
        side: 'W',
        rangeStart: 4,
        rangeEnd: 11,
        type: 'inflow',
        series: [{ tSec: 0, value: 6.0 }, { tSec: 10, value: 6.0 }, { tSec: 20, value: 2.0 }],
      },
      { side: 'E', rangeStart: 4, rangeEnd: 11, type: 'open' },
    ];
    const chanLedger = createMassBalanceLedgerFromArena(channel);
    const chanBackend = new CpuTsBackend({ ledger: chanLedger });
    chanBackend.init(channel, boundaries);
    for (let s = 0; s < 120; s++) chanBackend.stepSwe(channel, 0.5);

    reconcileArenaMassBalance(chanLedger, channel);
    expect(chanLedger.cumInflowM3).toBeGreaterThan(20);
    expect(chanLedger.cumOutflowM3).toBeGreaterThan(0);
    expect(chanLedger.relativeError).toBeLessThan(MASS_BALANCE_TOLERANCE);

    const coast = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2 }));
    const tidalSpecs: BoundarySpec[] = [
      {
        side: 'W',
        rangeStart: 0,
        rangeEnd: 15,
        type: 'fixed_stage',
        series: [{ tSec: 0, value: 1.2 }, { tSec: 4, value: 1.2 }, { tSec: 5, value: 0.1 }],
      },
    ];
    const coastLedger = createMassBalanceLedgerFromArena(coast);
    const coastBackend = new CpuTsBackend({ ledger: coastLedger });
    coastBackend.init(coast, tidalSpecs);
    while (coastBackend.getSimTimeSec() < 12) coastBackend.stepSwe(coast, 0.5);

    reconcileArenaMassBalance(coastLedger, coast);
    expect(coastLedger.cumInflowM3).toBeGreaterThan(10);
    expect(coastLedger.cumOutflowM3).toBeGreaterThan(1);
    expect(coastLedger.relativeError).toBeLessThan(MASS_BALANCE_TOLERANCE);

    // 3) North inflow -> South open outflow verifies Y-axis boundary orientation & mass conservation
    const nsArena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2 }));
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) nsArena.z[cellIndex(16, x, y)] = 1.0 - 0.06 * y;
    }
    const nsLedger = createMassBalanceLedgerFromArena(nsArena);
    const nsBackend = new CpuTsBackend({ ledger: nsLedger });
    nsBackend.init(nsArena, [
      { side: 'N', rangeStart: 4, rangeEnd: 11, type: 'inflow', series: [{ tSec: 0, value: 5.0 }] },
      { side: 'S', rangeStart: 4, rangeEnd: 11, type: 'open' },
    ]);
    for (let s = 0; s < 80; s++) nsBackend.stepSwe(nsArena, 0.5);
    reconcileArenaMassBalance(nsLedger, nsArena);
    expect(nsLedger.cumInflowM3).toBeGreaterThan(15);
    expect(nsLedger.cumOutflowM3).toBeGreaterThan(0);
    expect(nsLedger.relativeError).toBeLessThan(MASS_BALANCE_TOLERANCE);
  });

  it('validates boundary specs, time-series interpolation, and CpuTsBackend lifecycle', () => {
    const series = [{ tSec: 0, value: 1 }, { tSec: 10, value: 5 }];
    expect(evaluateTimeSeries(undefined, 5)).toBe(0);
    expect(evaluateTimeSeries(series, -2)).toBe(1);
    expect(evaluateTimeSeries(series, 5)).toBeCloseTo(3, 12);
    expect(evaluateTimeSeries(series, 25)).toBe(5);

    const cfg = createGridConfig({ nx: 16, ny: 16, dx: 1 });
    expect(() =>
      compileBoundaries(cfg, [{ side: 'W', rangeStart: 0, rangeEnd: 16, type: 'open' }]),
    ).toThrow(RangeError);
    expect(() =>
      compileBoundaries(cfg, [
        { side: 'N', rangeStart: 0, rangeEnd: 4, type: 'inflow', series: [{ tSec: 0, value: -1 }] },
      ]),
    ).toThrow(RangeError);

    const arena = createSimStateArena(cfg);
    const backend = new CpuTsBackend();
    expect(backend.id).toBe('cpu-ts');
    expect(() => backend.stepSwe(arena, 0.5)).toThrow();
    backend.init(arena, []);
    expect(backend.stepSwe(arena, 0.5)).toEqual({ dtUsed: 0.5, maxVel: 0 });
    expect(backend.getSimTimeSec()).toBeCloseTo(0.5, 12);
    backend.dispose();
    expect(() => backend.stepSwe(arena, 0.5)).toThrow();
  });
});
