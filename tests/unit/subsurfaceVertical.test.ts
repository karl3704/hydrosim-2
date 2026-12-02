import { describe, expect, it } from 'vitest';
import {
  MASS_BALANCE_TOLERANCE,
  createMassBalanceLedgerFromArena,
  isMassConserved,
  reconcileArenaMassBalance,
} from '../../src/core/hydro/massBalance';
import {
  createGridConfig,
  createSimStateArena,
  layerIndex,
} from '../../src/core/state/arena';
import {
  DEFAULT_SOIL_PROFILES,
  SOIL_MATERIALS,
  SOIL_MATERIAL_IDS,
  applySoilProfileToArena,
  type SoilLayerTemplate,
} from '../../src/core/state/soilProfiles';
import { VEG_TYPES } from '../../src/core/state/vegetationSpecs';
import { TILE_ACTIVE, cellToTileIndex, clearActiveTiles } from '../../src/core/state/tileMask';
import {
  DEFAULT_INFILTRATION_PARAMS,
  computeDryCrustFactor,
  computeGreenAmptCapacity,
  computeRootMacroporeFactor,
  createSubsurfaceCarryState,
  resetSubsurfaceCarryState,
  stepInfiltration,
} from '../../src/core/subsurface/infiltration';
import {
  computeBrooksCoreyConductivity,
  computeEffectiveSaturation,
  stepPercolation,
} from '../../src/core/subsurface/percolation';

function makeUniformColumn(
  nLayers: number,
  materialId: SoilLayerTemplate['materialId'],
  thicknessM: number,
  initialSaturation?: number,
): SoilLayerTemplate[] {
  return Array.from({ length: nLayers }, () => ({
    materialId,
    thicknessM,
    ...(initialSaturation !== undefined ? { initialSaturation } : {}),
  }));
}

describe('Modified Green-Ampt infiltration (dry crust, root macropores, Hortonian excess)', () => {
  it('computes analytical Green-Ampt, crust hydrophobicity, and root macropore factors', () => {
    expect(computeRootMacroporeFactor(0)).toBe(1);
    expect(computeRootMacroporeFactor(-5)).toBe(1);
    const mature = computeRootMacroporeFactor(30);
    expect(mature).toBeGreaterThan(3.8);
    expect(mature).toBeLessThan(DEFAULT_INFILTRATION_PARAMS.maxRootFactor);

    const loam = SOIL_MATERIALS[SOIL_MATERIAL_IDS.LOAM]!;
    expect(computeDryCrustFactor(loam.residualTheta, loam.porosity, loam.residualTheta)).toBeCloseTo(0.15, 9);
    expect(computeDryCrustFactor(loam.fieldCapacity, loam.porosity, loam.residualTheta)).toBe(1);

    const fEarly = computeGreenAmptCapacity(loam.ks, loam.suctionHeadM, 0.05, loam.porosity, 0.2, 0);
    const fLate = computeGreenAmptCapacity(loam.ks, loam.suctionHeadM, 0.05, loam.porosity, 0.2, 0.1);
    expect(fEarly).toBeGreaterThan(fLate);
    expect(fLate).toBeGreaterThan(loam.ks);
    expect(computeGreenAmptCapacity(loam.ks, loam.suctionHeadM, 0.05, loam.porosity, loam.porosity, 0)).toBe(0);
  });

  it('throttles infiltration on bone-dry baked crust and breaks crust as topsoil wets up', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 6 }));
    applySoilProfileToArena(arena, makeUniformColumn(6, SOIL_MATERIAL_IDS.LOAM, 0.25, 0.35));

    // Cell 0: bone-dry baked crust (Se = 0); Cell 1: moist uncrusted (Se = 0.35)
    const loam = SOIL_MATERIALS[SOIL_MATERIAL_IDS.LOAM]!;
    arena.layerTheta[0] = loam.residualTheta;
    arena.h[0] = 0.05;
    arena.h[1] = 0.05;

    const ledger = createMassBalanceLedgerFromArena(arena);
    const res = stepInfiltration(arena, 5.0, { ledger });
    expect(res.infiltratingCellCount).toBe(2);
    expect(res.crustLimitedCellCount).toBe(1);
    expect(res.hortonianExcessCellCount).toBe(2);
    expect(isMassConserved(ledger)).toBe(true);

    // Bone-dry crust infiltrates much less -> higher Hortonian surface runoff left behind
    expect(arena.cumInfil[0]!).toBeLessThan(arena.cumInfil[1]! * 0.35);
    expect(arena.h[0]!).toBeGreaterThan(arena.h[1]!);

    // Once topsoil wets past crust threshold, crust breaks and crustLimitedCellCount drops to 0
    arena.layerTheta[0] = loam.fieldCapacity;
    const ledgerAfterWet = createMassBalanceLedgerFromArena(arena);
    const resAfterWet = stepInfiltration(arena, 5.0, { ledger: ledgerAfterWet });
    expect(resAfterWet.crustLimitedCellCount).toBe(0);
    expect(isMassConserved(ledgerAfterWet)).toBe(true);
  });

  it('boosts infiltration via mature root macropores and blocks sealed urban surfaces', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 }));
    applySoilProfileToArena(arena, makeUniformColumn(5, SOIL_MATERIAL_IDS.LOAM, 0.3, 0.4));

    // Cell 0: bare soil (vegAge = 0), Cell 1: mature forest (vegAge = 40 yr), Cell 2: urban sealed
    arena.vegType[0] = VEG_TYPES.BARE;
    arena.vegAge[0] = 0;
    arena.vegType[1] = VEG_TYPES.DECIDUOUS_FOREST;
    arena.vegAge[1] = 40;
    arena.vegType[2] = VEG_TYPES.URBAN;
    arena.layerKs[2] = 0;
    arena.layerMatId[2] = SOIL_MATERIAL_IDS.URBAN_SEALED;

    arena.h[0] = 0.05;
    arena.h[1] = 0.05;
    arena.h[2] = 0.05;

    const ledger = createMassBalanceLedgerFromArena(arena);
    const res = stepInfiltration(arena, 10.0, { ledger });
    expect(res.infiltratingCellCount).toBe(2);
    expect(arena.h[2]).toBeCloseTo(0.05, 7);
    expect(arena.cumInfil[2]).toBe(0);

    const ratio = arena.cumInfil[1]! / arena.cumInfil[0]!;
    expect(ratio).toBeGreaterThan(3.5);
    expect(ratio).toBeLessThanOrEqual(4.01);
    expect(isMassConserved(ledger)).toBe(true);
  });
});

describe('Brooks-Corey vertical percolation, perched water & Dunne exfiltration', () => {
  it('computes nonlinear Brooks-Corey conductivity and holds water at or below field capacity', () => {
    const gravel = SOIL_MATERIALS[SOIL_MATERIAL_IDS.GRAVEL]!;
    const clay = SOIL_MATERIALS[SOIL_MATERIAL_IDS.CLAY]!;

    expect(computeEffectiveSaturation(clay.residualTheta, clay.porosity, clay.residualTheta)).toBe(0);
    expect(computeEffectiveSaturation(clay.porosity, clay.porosity, clay.residualTheta)).toBe(1);

    const kGravelHalf =
      computeBrooksCoreyConductivity(
        gravel.residualTheta + 0.5 * (gravel.porosity - gravel.residualTheta),
        gravel.porosity,
        gravel.residualTheta,
        gravel.ks,
        gravel.brooksCoreyLambda,
      ) / gravel.ks;
    const kClayHalf =
      computeBrooksCoreyConductivity(
        clay.residualTheta + 0.5 * (clay.porosity - clay.residualTheta),
        clay.porosity,
        clay.residualTheta,
        clay.ks,
        clay.brooksCoreyLambda,
      ) / clay.ks;
    expect(kGravelHalf).toBeGreaterThan(kClayHalf * 100);

    // At field capacity, zero gravity drainage occurs
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 6 }));
    applySoilProfileToArena(arena, DEFAULT_SOIL_PROFILES.alluvialValley!.layers);
    const ledger = createMassBalanceLedgerFromArena(arena);
    const res = stepPercolation(arena, 60, { ledger });
    expect(res.percolatedVolumeM3).toBe(0);
    expect(res.exfiltratedVolumeM3).toBe(0);
    expect(isMassConserved(ledger)).toBe(true);
  });

  it('drains saturated sand down through layers and perches over a clay aquitard', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 }));
    const profile: SoilLayerTemplate[] = [
      { materialId: SOIL_MATERIAL_IDS.SAND, thicknessM: 0.2, initialSaturation: 1.0 },
      { materialId: SOIL_MATERIAL_IDS.SAND, thicknessM: 0.3, initialSaturation: 0.25 },
      { materialId: SOIL_MATERIAL_IDS.CLAY, thicknessM: 0.5, initialSaturation: 0.5 },
      { materialId: SOIL_MATERIAL_IDS.SAND, thicknessM: 0.5, initialSaturation: 0.2 },
      { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 1.0, initialSaturation: 0.5 },
    ];
    applySoilProfileToArena(arena, profile);
    const ledger = createMassBalanceLedgerFromArena(arena);
    const carry = createSubsurfaceCarryState(arena);

    const sand1Init = arena.layerTheta[layerIndex(arena.cellCount, 1, 0)]!;
    const clayInit = arena.layerTheta[layerIndex(arena.cellCount, 2, 0)]!;
    for (let s = 0; s < 60; s++) {
      stepPercolation(arena, 60, { carry });
    }
    reconcileArenaMassBalance(ledger, arena);

    const sand0 = arena.layerTheta[layerIndex(arena.cellCount, 0, 0)]!;
    const sand1 = arena.layerTheta[layerIndex(arena.cellCount, 1, 0)]!;
    const clay2 = arena.layerTheta[layerIndex(arena.cellCount, 2, 0)]!;

    // Layer 0 drained into Layer 1, while clay aquitard (Ks = 8.33e-8) severely impeded entry
    expect(sand0).toBeLessThan(SOIL_MATERIALS[SOIL_MATERIAL_IDS.SAND]!.porosity - 0.1);
    expect(sand1).toBeGreaterThan(sand1Init + 0.08);
    expect(clay2 - clayInit).toBeLessThan(0.002);
    expect(isMassConserved(ledger)).toBe(true);
  });

  it('cascades deep overfill upward into Dunne exfiltration and wakes active SWE tiles', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 32, ny: 32, dx: 2, nLayers: 6 }));
    applySoilProfileToArena(arena, makeUniformColumn(6, SOIL_MATERIAL_IDS.LOAM, 0.25, 1.0));
    clearActiveTiles(arena.activeTiles);

    // Inject excess water into bottom layer (layer 5) of cell (20, 18) -> idx = 18*32 + 20
    const cellIdx = 18 * 32 + 20;
    const bottomIdx = layerIndex(arena.cellCount, 5, cellIdx);
    const excessDepthM = 0.04; // dTheta = 0.04 / 0.25 = 0.16 above porosity
    arena.layerTheta[bottomIdx] = arena.layerPorosity[bottomIdx]! + excessDepthM / 0.25;

    const ledger = createMassBalanceLedgerFromArena(arena);
    const res = stepPercolation(arena, 5.0, { ledger });

    expect(res.exfiltratingCellCount).toBe(1);
    expect(res.exfiltratedVolumeM3).toBeCloseTo(excessDepthM * 4, 5);
    expect(res.upwardCascadeVolumeM3).toBeCloseTo(excessDepthM * 5 * 4, 4);
    expect(arena.h[cellIdx]).toBeCloseTo(excessDepthM, 6);

    // Every soil layer is clamped to <= porosity and the tile was woken up
    for (let k = 0; k < 6; k++) {
      const idx = layerIndex(arena.cellCount, k, cellIdx);
      expect(arena.layerTheta[idx]!).toBeLessThanOrEqual(arena.layerPorosity[idx]!);
    }
    expect(arena.activeTiles[cellToTileIndex(32, 20, 18)]).toBe(TILE_ACTIVE);
    expect(isMassConserved(ledger)).toBe(true);
  });

  it('absorbs upward saturation cascade in an unsaturated upper layer without premature surface exfiltration', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 1, nLayers: 5 }));
    const profile: SoilLayerTemplate[] = [
      { materialId: SOIL_MATERIAL_IDS.LOAM, thicknessM: 0.2, initialSaturation: 0.5 },
      { materialId: SOIL_MATERIAL_IDS.LOAM, thicknessM: 0.2, initialSaturation: 0.5 },
      { materialId: SOIL_MATERIAL_IDS.LOAM, thicknessM: 0.2, initialSaturation: 1.0 },
      { materialId: SOIL_MATERIAL_IDS.LOAM, thicknessM: 0.2, initialSaturation: 1.0 },
      { materialId: SOIL_MATERIAL_IDS.LOAM, thicknessM: 0.2, initialSaturation: 1.0 },
    ];
    applySoilProfileToArena(arena, profile);

    const bottomIdx = layerIndex(arena.cellCount, 4, 0);
    arena.layerTheta[bottomIdx] = arena.layerPorosity[bottomIdx]! + 0.05; // 0.01 m excess

    const ledger = createMassBalanceLedgerFromArena(arena);
    const res = stepPercolation(arena, 1.0, { ledger });
    expect(res.exfiltratingCellCount).toBe(0);
    expect(arena.h[0]).toBe(0);
    expect(arena.layerTheta[layerIndex(arena.cellCount, 1, 0)]!).toBeGreaterThan(0.245);
    expect(isMassConserved(ledger)).toBe(true);
  });
});

describe('Configurable 5..10 layers, long-run Float32 mass conservation & guards', () => {
  it.each([5, 6, 8, 10])('maintains < 1e-6 mass balance across %i soil layers over coupled storm + drainage', (nLayers) => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers }));
    const profile: SoilLayerTemplate[] = Array.from({ length: nLayers }, (_, k) => ({
      materialId: k === nLayers - 1 ? SOIL_MATERIAL_IDS.BEDROCK : k % 2 === 0 ? SOIL_MATERIAL_IDS.SANDY_LOAM : SOIL_MATERIAL_IDS.SAND,
      thicknessM: 0.25 + k * 0.05,
      initialSaturation: 0.15 + 0.05 * (k % 3),
    }));
    applySoilProfileToArena(arena, profile);
    arena.h.fill(0.08);
    arena.vegAge.fill(12);

    const ledger = createMassBalanceLedgerFromArena(arena);
    const carry = createSubsurfaceCarryState(arena);

    for (let step = 0; step < 120; step++) {
      stepInfiltration(arena, 5.0, { carry });
      stepPercolation(arena, 5.0, { carry });
    }
    reconcileArenaMassBalance(ledger, arena);

    expect(ledger.relativeError).toBeLessThan(MASS_BALANCE_TOLERANCE);
    expect(isMassConserved(ledger)).toBe(true);
    expect(arena.h[0]!).toBeLessThan(0.08);
    expect(arena.layerTheta[layerIndex(arena.cellCount, 1, 0)]!).toBeGreaterThan(0);
  });

  it('prevents Float32 trickle mass drift over 2000 tiny clay steps with SubsurfaceCarryState', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 1, nLayers: 5 }));
    applySoilProfileToArena(arena, makeUniformColumn(5, SOIL_MATERIAL_IDS.CLAY, 0.25, 0.5));
    arena.h.fill(1.0); // ulp(1.0) = 5.96e-8; clay dt=1s infil ~1e-7 -> classic Float32 trickle hazard

    const ledger = createMassBalanceLedgerFromArena(arena);
    const carry = createSubsurfaceCarryState(arena);

    for (let step = 0; step < 2000; step++) {
      stepInfiltration(arena, 1.0, { carry });
      stepPercolation(arena, 1.0, { carry });
    }
    reconcileArenaMassBalance(ledger, arena);

    expect(arena.cumInfil[0]!).toBeGreaterThan(1e-4);
    expect(ledger.relativeError).toBeLessThan(1e-7);
    expect(isMassConserved(ledger)).toBe(true);

    // External mutation invalidates carry cleanly without creating NaN/negative values
    arena.h[0] = 0.5;
    resetSubsurfaceCarryState(carry, arena);
    expect(carry.hCarry[0]).toBe(0);
  });

  it('validates invalid dtSub, parameters, and mismatched carry buffers', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 }));
    const otherArena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 6 }));
    const wrongCarry = createSubsurfaceCarryState(otherArena);

    expect(() => stepInfiltration(arena, -1)).toThrow(RangeError);
    expect(() => stepPercolation(arena, Number.NaN)).toThrow(RangeError);
    expect(() => stepInfiltration(arena, 1, { params: { minCrustFactor: 0 } })).toThrow(RangeError);
    expect(() => stepInfiltration(arena, 1, { carry: wrongCarry })).toThrow(RangeError);
    expect(() => stepPercolation(arena, 1, { carry: wrongCarry })).toThrow(RangeError);
  });
});
