import { describe, expect, it } from 'vitest';
import { type BoundarySpec } from '../../src/core/engine/computeBackend';
import {
  compileGauge,
  createGaugeHydrographStats,
  sampleGauge,
  updateGaugeHydrographStats,
} from '../../src/core/hydro/gauges';
import {
  MASS_BALANCE_TOLERANCE,
  createMassBalanceLedgerFromArena,
  reconcileArenaMassBalance,
} from '../../src/core/hydro/massBalance';
import {
  barrierXIndex,
  cellIndex,
  createGridConfig,
  createSimStateArena,
} from '../../src/core/state/arena';
import { H_EPS, desingularizeVelocity } from '../../src/core/swe/hllFlux';
import { CpuTsBackend } from '../../src/core/swe/stepSwe';

describe('HydroSim 2D SWE Physics Benchmarks — Static, Barriers & EA Tests 1–2', () => {
  it('Lake-at-Rest (C-Property): holds quiescent surface for 500 steps on steep DEM with island & ridge', () => {
    const cfg = createGridConfig({ nx: 32, ny: 32, dx: 2 });
    const arena = createSimStateArena(cfg);
    const eta = 4.0;
    const initialH = new Float32Array(arena.cellCount);

    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 32; x++) {
        const idx = cellIndex(32, x, y);
        const rIsland2 = (x - 10) * (x - 10) + (y - 12) * (y - 12);
        const rRidge2 = (x - 22) * (x - 22) + (y - 18) * (y - 18);
        // Steep irregular DEM with emergent island (z > eta) and submerged ridge (z < eta)
        const bed = Math.fround(
          0.06 * x + 0.04 * y + 5.5 * Math.exp(-rIsland2 / 14) + 1.8 * Math.exp(-rRidge2 / 18),
        );
        arena.z[idx] = bed;
        const hi = bed < eta ? Math.fround(eta - bed) : 0;
        arena.h[idx] = hi;
        initialH[idx] = hi;
      }
    }
    arena.manningN.fill(0.03);

    const ledger = createMassBalanceLedgerFromArena(arena);
    const backend = new CpuTsBackend({ ledger });
    backend.init(arena, []);

    let maxComponentVelEver = 0;
    for (let step = 0; step < 500; step++) {
      backend.stepSwe(arena, 0.5);
      for (let i = 0; i < arena.cellCount; i++) {
        const hi = arena.h[i] ?? 0;
        if (hi <= 0) continue;
        const u = Math.abs(desingularizeVelocity(hi, arena.qx[i] ?? 0));
        const v = Math.abs(desingularizeVelocity(hi, arena.qy[i] ?? 0));
        if (u > maxComponentVelEver) maxComponentVelEver = u;
        if (v > maxComponentVelEver) maxComponentVelEver = v;
      }
    }

    let maxDeltaH = 0;
    for (let i = 0; i < arena.cellCount; i++) {
      const dh = Math.abs((arena.h[i] ?? 0) - (initialH[i] ?? 0));
      if (dh > maxDeltaH) maxDeltaH = dh;
    }

    reconcileArenaMassBalance(ledger, arena);
    expect(maxDeltaH).toBeLessThan(1e-6);
    expect(maxComponentVelEver).toBeLessThan(1e-6);
    expect(ledger.relativeError).toBeLessThan(MASS_BALANCE_TOLERANCE);
  });

  it('Sub-Grid Barrier Seal & Overtopping: 0.0 m^3 leakage below crest, exact conservation above crest', () => {
    const cfg = createGridConfig({ nx: 32, ny: 16, dx: 2 });
    const arena = createSimStateArena(cfg);
    arena.manningN.fill(0.03);
    const crestZ = 1.5;

    for (let y = 0; y < 16; y++) {
      arena.barrierX[barrierXIndex(32, 16, y)] = crestZ;
      for (let x = 0; x < 16; x++) {
        arena.h[cellIndex(32, x, y)] = x < 8 ? 1.45 : 1.5;
      }
    }

    const gauge = compileGauge(cfg, { id: 'levee', labelKey: 'g.levee', cellsA: [16, 0], cellsB: [16, 15] });
    const ledgerSeal = createMassBalanceLedgerFromArena(arena);
    const backend = new CpuTsBackend({ ledger: ledgerSeal });
    backend.init(arena, []);

    let maxSealedQ = 0;
    for (let step = 0; step < 120; step++) {
      maxSealedQ = Math.max(maxSealedQ, Math.abs(sampleGauge(arena, gauge).dischargeM3s));
      backend.stepSwe(arena, 0.5);
    }

    let leakedVolM3 = 0;
    const cellArea = cfg.dx * cfg.dx;
    for (let y = 0; y < 16; y++) {
      for (let x = 16; x < 32; x++) leakedVolM3 += (arena.h[cellIndex(32, x, y)] ?? 0) * cellArea;
    }
    reconcileArenaMassBalance(ledgerSeal, arena);
    expect(leakedVolM3).toBe(0);
    expect(maxSealedQ).toBe(0);
    expect(ledgerSeal.relativeError).toBeLessThan(MASS_BALANCE_TOLERANCE);

    // Phase 2: Raise West reservoir to 2.4 m (> 1.5 m crest) and verify overtopping + conservation
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) arena.h[cellIndex(32, x, y)] = 2.4;
    }
    const ledgerOvertop = createMassBalanceLedgerFromArena(arena);
    backend.attachMassLedger(ledgerOvertop);
    const stats = createGaugeHydrographStats(gauge.id);

    while (backend.getSimTimeSec() < 120) {
      const pre = sampleGauge(arena, gauge);
      const { dtUsed } = backend.stepSwe(arena, 0.5);
      updateGaugeHydrographStats(stats, pre, backend.getSimTimeSec(), dtUsed);
    }

    let eastVolM3 = 0;
    let minWestH = Number.POSITIVE_INFINITY;
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) minWestH = Math.min(minWestH, arena.h[cellIndex(32, x, y)] ?? 0);
      for (let x = 16; x < 32; x++) eastVolM3 += (arena.h[cellIndex(32, x, y)] ?? 0) * cellArea;
    }
    reconcileArenaMassBalance(ledgerOvertop, arena);
    expect(stats.peakDischargeM3s).toBeGreaterThan(20);
    expect(eastVolM3).toBeGreaterThan(600);
    expect(minWestH).toBeGreaterThanOrEqual(crestZ - 1e-3);
    expect(Math.abs(stats.cumVolumeM3 - eastVolM3) / eastVolM3).toBeLessThan(1e-6);
    expect(ledgerOvertop.relativeError).toBeLessThan(MASS_BALANCE_TOLERANCE);
  });

  it('UK EA Test 1 (Disconnected Water Body): fills Basin 1, overtops ridge into Basin 2 within ±2%', () => {
    const cfg = createGridConfig({ nx: 32, ny: 16, dx: 1 });
    const arena = createSimStateArena(cfg);
    arena.manningN.fill(0.02);
    const ridgeZ = 1.0;

    // Basin 1: x=[0..14] z=0; Ridge sill: x=15 z=1.0; Basin 2: x=[16..31] z=0
    for (let y = 0; y < 16; y++) {
      arena.z[cellIndex(32, 15, y)] = ridgeZ;
    }

    const cellArea = cfg.dx * cfg.dx;
    const basin1Area = 15 * 16 * cellArea;
    const basin2Area = 16 * 16 * cellArea;
    const boundaries: BoundarySpec[] = [
      {
        side: 'W',
        rangeStart: 0,
        rangeEnd: 15,
        type: 'inflow',
        // ~368 m^3 injected (Basin 1 capacity = 240 m^3 -> excess 128 m^3 -> analytical h2 = 0.50 m)
        series: [
          { tSec: 0, value: 9.2 },
          { tSec: 39.5, value: 9.2 },
          { tSec: 40.5, value: 0 },
        ],
      },
    ];

    const ledger = createMassBalanceLedgerFromArena(arena);
    const backend = new CpuTsBackend({ ledger });
    backend.init(arena, boundaries);

    while (backend.getSimTimeSec() < 900) {
      backend.stepSwe(arena, 0.5);
    }

    let b2Sum = 0;
    let b2Min = Number.POSITIVE_INFINITY;
    let b2Max = 0;
    let b2MaxVel = 0;
    for (let y = 0; y < 16; y++) {
      for (let x = 16; x < 32; x++) {
        const idx = cellIndex(32, x, y);
        const hi = arena.h[idx] ?? 0;
        b2Sum += hi;
        if (hi < b2Min) b2Min = hi;
        if (hi > b2Max) b2Max = hi;
        const u = desingularizeVelocity(hi, arena.qx[idx] ?? 0);
        const v = desingularizeVelocity(hi, arena.qy[idx] ?? 0);
        b2MaxVel = Math.max(b2MaxVel, Math.hypot(u, v));
      }
    }

    reconcileArenaMassBalance(ledger, arena);
    const b2MeanH = b2Sum / (16 * 16);
    const analyticalH2 = (ledger.cumInflowM3 - basin1Area * ridgeZ) / basin2Area;
    const relErr = Math.abs(b2MeanH - analyticalH2) / analyticalH2;

    expect(analyticalH2).toBeCloseTo(0.5, 1);
    expect(relErr).toBeLessThan(0.02);
    expect(b2Max - b2Min).toBeLessThan(0.005);
    expect(b2MaxVel).toBeLessThan(0.02);
    expect(ledger.relativeError).toBeLessThan(MASS_BALANCE_TOLERANCE);
  });

  it('UK EA Test 2 (Floodplain Depressions): fills depressions in exact sill order & conserves ponding', () => {
    const cfg = createGridConfig({ nx: 48, ny: 16, dx: 1 });
    const arena = createSimStateArena(cfg);
    arena.manningN.fill(0.02);

    // Sequential descending depressions along X with crisp 1-cell sills:
    // D1 [0..14] z=2.0 -> Sill1 [15] z=2.5 -> D2 [16..30] z=1.0 -> Sill2 [31] z=1.5 -> D3 [32..47] z=0.0
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 48; x++) {
        const idx = cellIndex(48, x, y);
        if (x <= 14) arena.z[idx] = 2.0;
        else if (x === 15) arena.z[idx] = 2.5;
        else if (x <= 30) arena.z[idx] = 1.0;
        else if (x === 31) arena.z[idx] = 1.5;
        else arena.z[idx] = 0.0;
      }
    }

    const boundaries: BoundarySpec[] = [
      {
        side: 'W',
        rangeStart: 0,
        rangeEnd: 15,
        type: 'inflow',
        // D1 & D2 sill capacities = 15*16*1*0.5 = 120 m^3 each; inject ~320 m^3 -> ~80 m^3 spills into D3
        series: [
          { tSec: 0, value: 8.0 },
          { tSec: 39.5, value: 8.0 },
          { tSec: 40.5, value: 0 },
        ],
      },
    ];

    const ledger = createMassBalanceLedgerFromArena(arena);
    const backend = new CpuTsBackend({ ledger });
    backend.init(arena, boundaries);

    let tWetD1 = -1;
    let tWetD2 = -1;
    let tWetD3 = -1;

    while (backend.getSimTimeSec() < 750) {
      backend.stepSwe(arena, 0.5);
      const t = backend.getSimTimeSec();
      if (tWetD1 < 0 && (arena.h[cellIndex(48, 7, 8)] ?? 0) > H_EPS * 10) tWetD1 = t;
      if (tWetD2 < 0 && (arena.h[cellIndex(48, 23, 8)] ?? 0) > H_EPS * 10) tWetD2 = t;
      if (tWetD3 < 0 && (arena.h[cellIndex(48, 39, 8)] ?? 0) > H_EPS * 10) tWetD3 = t;
    }

    const avgDepth = (x0: number, x1: number): number => {
      let s = 0;
      let count = 0;
      for (let y = 0; y < 16; y++) {
        for (let x = x0; x <= x1; x++) {
          s += arena.h[cellIndex(48, x, y)] ?? 0;
          count++;
        }
      }
      return s / count;
    };

    reconcileArenaMassBalance(ledger, arena);
    expect(tWetD1).toBeGreaterThan(0);
    expect(tWetD2).toBeGreaterThan(tWetD1);
    expect(tWetD3).toBeGreaterThan(tWetD2);
    // D1 and D2 retain full residual ponding right at their 0.50 m sill crests
    expect(avgDepth(0, 14)).toBeGreaterThan(0.495);
    expect(avgDepth(0, 14)).toBeLessThan(0.52);
    expect(avgDepth(16, 30)).toBeGreaterThan(0.495);
    expect(avgDepth(16, 30)).toBeLessThan(0.52);
    // D3 collects the remaining ~80 m^3 spillover (~0.30 m average depth across 16x16 cells)
    expect(avgDepth(32, 47)).toBeGreaterThan(0.28);
    expect(ledger.relativeError).toBeLessThan(MASS_BALANCE_TOLERANCE);
  });
});
