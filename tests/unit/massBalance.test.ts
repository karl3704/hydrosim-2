import { describe, expect, it } from 'vitest';
import {
  MASS_BALANCE_TOLERANCE,
  cloneMassBalanceLedger,
  computeArenaStorage,
  createMassBalanceLedger,
  createMassBalanceLedgerFromArena,
  getExpectedStorageM3,
  getMassBalanceErrorM3,
  isMassConserved,
  reconcileArenaMassBalance,
  recordMassFluxes,
  updateMassBalance,
} from '../../src/core/hydro/massBalance';
import {
  cellIndex,
  createGridConfig,
  createSimStateArena,
  layerIndex,
} from '../../src/core/state/arena';
import {
  DEFAULT_SOIL_PROFILES,
  applySoilProfileToArena,
} from '../../src/core/state/soilProfiles';

describe('Float64 MassBalanceLedger & arena storage accounting', () => {
  it('computes exact storage breakdown across surface, subsurface, canopy, and snow', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 }));
    const cellArea = 4; // 2m x 2m

    // 10 cells with 0.5m surface water -> 10 * 0.5 * 4 = 20 m^3
    for (let x = 0; x < 10; x++) {
      arena.h[cellIndex(16, x, 0)] = 0.5;
    }
    // All 256 cells, layer 0: dz = 0.5m, theta = 0.25 -> 256 * 0.5 * 0.25 * 4 = 128 m^3
    arena.layerDz.fill(0.5, 0, arena.cellCount);
    arena.layerTheta.fill(0.25, 0, arena.cellCount);
    // 4 cells canopy storage = 0.002m -> 4 * 0.002 * 4 = 0.032 m^3
    for (let i = 0; i < 4; i++) {
      arena.canopyStorage[i] = 0.002;
    }
    // 2 cells snow SWE = 0.125m -> 2 * 0.125 * 4 = 1.0 m^3
    arena.snowSwe[0] = 0.125;
    arena.snowSwe[1] = 0.125;

    const storage = computeArenaStorage(arena);
    expect(storage.surfaceM3).toBeCloseTo(20, 9);
    expect(storage.subsurfaceM3).toBeCloseTo(128, 9);
    expect(storage.canopyM3).toBeCloseTo(4 * 0.002 * cellArea, 7);
    expect(storage.snowM3).toBeCloseTo(1.0, 9);
    expect(storage.totalM3).toBeCloseTo(149.032, 6);
  });

  it('maintains < 1e-6 relative error across rain, inflow, outflow, ET, and internal transfers', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 32, ny: 32, dx: 2, nLayers: 6 }));
    applySoilProfileToArena(arena, DEFAULT_SOIL_PROFILES.alluvialValley!.layers);
    const ledger = createMassBalanceLedgerFromArena(arena);
    const cellArea = 4;

    expect(ledger.relativeError).toBe(0);
    expect(isMassConserved(ledger)).toBe(true);

    // 1) Uniform rain of 0.01 m over 1024 cells -> 40.96 m^3
    const rainDepth = 0.01;
    for (let i = 0; i < arena.cellCount; i++) {
      arena.h[i] = (arena.h[i] ?? 0) + rainDepth;
    }
    recordMassFluxes(ledger, { rainM3: rainDepth * arena.cellCount * cellArea });

    // 2) Internal infiltration: move 0.004 m from surface to layer 0 (dz = 0.25 -> dTheta = 0.016)
    const infilDepth = 0.004;
    for (let i = 0; i < arena.cellCount; i++) {
      arena.h[i] = (arena.h[i] ?? 0) - infilDepth;
      const l0 = layerIndex(arena.cellCount, 0, i);
      arena.layerTheta[l0] = (arena.layerTheta[l0] ?? 0) + infilDepth / (arena.layerDz[l0] ?? 1);
    }

    // 3) Boundary inflow into cell 0 (+2.0 m^3 -> +0.5 m depth)
    arena.h[0] = (arena.h[0] ?? 0) + 0.5;
    recordMassFluxes(ledger, { inflowM3: 2.0 });

    // 4) Boundary outflow from cell 1023 (-0.002 m -> -0.008 m^3) & ET from canopy/surface
    arena.h[1023] = (arena.h[1023] ?? 0) - 0.002;
    recordMassFluxes(ledger, { outflowM3: 0.002 * cellArea });

    const etDepth = 0.001;
    for (let i = 0; i < 50; i++) {
      arena.h[i] = (arena.h[i] ?? 0) - etDepth;
    }
    recordMassFluxes(ledger, { etM3: 50 * etDepth * cellArea });

    reconcileArenaMassBalance(ledger, arena);
    expect(ledger.relativeError).toBeLessThan(MASS_BALANCE_TOLERANCE);
    expect(isMassConserved(ledger)).toBe(true);
    expect(Math.abs(getMassBalanceErrorM3(ledger))).toBeLessThan(1e-3);
  });

  it('detects mass conservation violations and handles zero-water edge cases safely', () => {
    // Completely dry domain with zero fluxes -> relativeError === 0 (no NaN)
    const dryLedger = createMassBalanceLedger(0);
    expect(dryLedger.relativeError).toBe(0);
    expect(isMassConserved(dryLedger)).toBe(true);

    // Spurious numerical water created from zero inputs -> immediately flagged
    updateMassBalance(dryLedger, 0.001);
    expect(dryLedger.relativeError).toBe(1);
    expect(isMassConserved(dryLedger)).toBe(false);

    // Explicit violation above 1e-6 threshold
    const ledger = createMassBalanceLedger(1000);
    recordMassFluxes(ledger, { rainM3: 500, outflowM3: 200 });
    expect(getExpectedStorageM3(ledger)).toBe(1300);
    updateMassBalance(ledger, 1300.01); // 0.01 / 1500 = 6.67e-6 > 1e-6
    expect(ledger.relativeError).toBeGreaterThan(MASS_BALANCE_TOLERANCE);
    expect(isMassConserved(ledger)).toBe(false);
  });

  it('preserves Float64 accumulation precision on a 256^2 grid over 1000 tiny flux steps', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 256, ny: 256, dx: 1, nLayers: 5 }));
    const ledger = createMassBalanceLedgerFromArena(arena);

    const stepRain = 0.001; // 1e-3 m^3 per step
    for (let step = 0; step < 1000; step++) {
      recordMassFluxes(ledger, { rainM3: stepRain });
    }
    // Put exact 1.0 m^3 total volume into cell 0 (dx=1 -> h=1.0)
    arena.h[0] = 1.0;
    reconcileArenaMassBalance(ledger, arena);
    expect(ledger.cumRainM3).toBeCloseTo(1.0, 12);
    expect(ledger.relativeError).toBeLessThan(1e-12);
    expect(isMassConserved(ledger)).toBe(true);
  });

  it('rejects negative or non-finite inputs and isolates cloned snapshots', () => {
    expect(() => createMassBalanceLedger(-1)).toThrow(RangeError);
    expect(() => createMassBalanceLedger(Number.NaN)).toThrow(RangeError);

    const ledger = createMassBalanceLedger(100);
    expect(() => recordMassFluxes(ledger, { rainM3: -0.5 })).toThrow(RangeError);
    expect(() => recordMassFluxes(ledger, { outflowM3: Number.POSITIVE_INFINITY })).toThrow(
      RangeError,
    );
    expect(() => updateMassBalance(ledger, -0.01)).toThrow(RangeError);

    const snap = cloneMassBalanceLedger(ledger);
    recordMassFluxes(ledger, { rainM3: 25 });
    expect(snap.cumRainM3).toBe(0);
    expect(ledger.cumRainM3).toBe(25);
  });
});
