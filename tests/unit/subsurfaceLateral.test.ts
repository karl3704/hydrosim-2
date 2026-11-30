import { describe, expect, it } from 'vitest';
import {
  MASS_BALANCE_TOLERANCE,
  createMassBalanceLedgerFromArena,
  isMassConserved,
  reconcileArenaMassBalance,
} from '../../src/core/hydro/massBalance';
import {
  cellIndex,
  createGridConfig,
  createSimStateArena,
  layerIndex,
} from '../../src/core/state/arena';
import {
  SOIL_MATERIALS,
  SOIL_MATERIAL_IDS,
  applySoilProfileToArena,
  type SoilLayerTemplate,
} from '../../src/core/state/soilProfiles';
import { TILE_ACTIVE, cellToTileIndex, clearActiveTiles } from '../../src/core/state/tileMask';
import {
  createSubsurfaceCarryState,
  stepInfiltration,
} from '../../src/core/subsurface/infiltration';
import {
  computeDarcyFaceFlux,
  computeFaceHarmonicKs,
  createLateralFlowWorkspace,
  stepLateralFlow,
} from '../../src/core/subsurface/lateralFlow';
import { stepPercolation } from '../../src/core/subsurface/percolation';
import {
  computeEquilibriumWaterTable,
  initializeWaterTable,
} from '../../src/core/subsurface/waterTableInit';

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

function buildIncisedValleyZ(arena: ReturnType<typeof createSimStateArena>, bankZ = 10, riverZ = 7): void {
  const { nx, ny } = arena.config;
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const idx = cellIndex(nx, x, y);
      // 2-cell wide incised river channel along x = 7, 8
      arena.z[idx] = x === 7 || x === 8 ? riverZ : bankZ + Math.abs(x - 7.5) * 0.05;
    }
  }
}

describe('2D Lateral Darcy/Dupuit Throughflow & Baseflow', () => {
  it('computes harmonic face Ks and upwind Darcy/Dupuit face flux accurately', () => {
    expect(computeFaceHarmonicKs(1e-3, 1e-3)).toBeCloseTo(1e-3, 12);
    expect(computeFaceHarmonicKs(1e-3, 1e-6)).toBeCloseTo(1.998e-6, 9);
    expect(computeFaceHarmonicKs(1e-3, 0)).toBe(0);
    expect(computeFaceHarmonicKs(0, 1e-3)).toBe(0);

    // Equal head => zero flux; positive head gradient => positive L -> R flux
    expect(computeDarcyFaceFlux(1e-3, 0.5, 0.5, 10.0, 10.0, 2.0)).toBe(0);
    expect(computeDarcyFaceFlux(1e-3, 0.8, 0.2, 10.4, 10.0, 2.0)).toBeCloseTo(1e-3 * 0.8 * 0.2, 12);
    expect(computeDarcyFaceFlux(1e-3, 0.2, 0.8, 10.0, 10.4, 2.0)).toBeCloseTo(-1e-3 * 0.8 * 0.2, 12);
    // Dry high-elevation neighbor (hSatL = 0, headL = 12) must not push water into wet lower cell (headR = 10)
    expect(computeDarcyFaceFlux(1e-3, 0, 0.8, 12.0, 10.0, 2.0)).toBe(0);
  });

  it('preserves exact hydrostatic equilibrium on a flat water table over variable terrain and river stage', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 6 }));
    applySoilProfileToArena(arena, makeUniformColumn(6, SOIL_MATERIAL_IDS.GRAVEL, 1.0));

    // Variable terrain z in [6.0, 9.2], flat phreatic surface z_wt = 6.5 m (river flooded to 6.5 m where z < 6.5)
    const flatWt = 6.5;
    const gravel = SOIL_MATERIALS[SOIL_MATERIAL_IDS.GRAVEL]!;
    const thetaFc = Math.fround(gravel.fieldCapacity);
    const phi = Math.fround(gravel.porosity);

    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        const i = cellIndex(16, x, y);
        const zi = x === 7 || x === 8 ? 6.0 : 7.2 + (x % 4) * 0.5 + (y % 3) * 0.25;
        arena.z[i] = zi;
        if (zi < flatWt) arena.h[i] = flatWt - zi;
        let zTop = zi;
        for (let k = 0; k < 6; k++) {
          const zBot = zTop - 1.0;
          const idx = layerIndex(arena.cellCount, k, i);
          if (flatWt >= zTop) arena.layerTheta[idx] = phi;
          else if (flatWt <= zBot) arena.layerTheta[idx] = thetaFc;
          else arena.layerTheta[idx] = Math.fround(thetaFc + ((flatWt - zBot) / 1.0) * (phi - thetaFc));
          zTop = zBot;
        }
      }
    }

    const ledger = createMassBalanceLedgerFromArena(arena);
    const latRes = stepLateralFlow(arena, 60.0, { ledger });
    const percRes = stepPercolation(arena, 60.0, { ledger });

    // Pure Float32 layerTheta quantization floor is ~1e-8 relative to ~1000 m^3 aquifer storage
    expect(latRes.lateralVolumeM3).toBeLessThan(1e-5);
    expect(latRes.lateralVolumeM3 / ledger.initialStorageM3).toBeLessThan(1e-8);
    expect(latRes.exfiltratedVolumeM3).toBe(0);
    expect(percRes.percolatedVolumeM3).toBe(0);
    expect(isMassConserved(ledger)).toBe(true);
  });

  it('routes perched hillslope throughflow downhill and respects impermeable sealed cutoffs', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 }));
    const profile: SoilLayerTemplate[] = [
      { materialId: SOIL_MATERIAL_IDS.SAND, thicknessM: 0.4, initialSaturation: 0.2 },
      { materialId: SOIL_MATERIAL_IDS.GRAVEL, thicknessM: 0.6, initialSaturation: 0.15 },
      { materialId: SOIL_MATERIAL_IDS.CLAY, thicknessM: 0.8, initialSaturation: 0.5 },
      { materialId: SOIL_MATERIAL_IDS.SAND, thicknessM: 1.0, initialSaturation: 0.2 },
      { materialId: SOIL_MATERIAL_IDS.BEDROCK, thicknessM: 1.0, initialSaturation: 0.5 },
    ];
    applySoilProfileToArena(arena, profile);

    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        const i = cellIndex(16, x, y);
        arena.z[i] = 20 - x * 0.4; // Steady 20% downhill slope along +x
      }
    }

    // Saturate perched gravel layer (k = 1) on uphill side (x <= 4) and place sealed cutoff at x = 8
    const gravelPhi = SOIL_MATERIALS[SOIL_MATERIAL_IDS.GRAVEL]!.porosity;
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x <= 4; x++) {
        arena.layerTheta[layerIndex(arena.cellCount, 1, cellIndex(16, x, y))] = gravelPhi;
      }
      const wallIdx = layerIndex(arena.cellCount, 1, cellIndex(16, 8, y));
      arena.layerKs[wallIdx] = 0;
      arena.layerMatId[wallIdx] = SOIL_MATERIAL_IDS.URBAN_SEALED;
    }

    const carry = createSubsurfaceCarryState(arena);
    const ledger = createMassBalanceLedgerFromArena(arena);
    const ws = createLateralFlowWorkspace(arena);
    const initX5 = arena.layerTheta[layerIndex(arena.cellCount, 1, cellIndex(16, 5, 8))]!;
    const initX9 = arena.layerTheta[layerIndex(arena.cellCount, 1, cellIndex(16, 9, 8))]!;

    for (let s = 0; s < 40; s++) {
      stepLateralFlow(arena, 20.0, { carry, workspace: ws, params: { horizontalAnisotropy: 2.0 } });
    }
    reconcileArenaMassBalance(ledger, arena);

    const afterX5 = arena.layerTheta[layerIndex(arena.cellCount, 1, cellIndex(16, 5, 8))]!;
    const afterX9 = arena.layerTheta[layerIndex(arena.cellCount, 1, cellIndex(16, 9, 8))]!;
    expect(afterX5).toBeGreaterThan(initX5 + 0.05);
    expect(afterX9).toBeCloseTo(initX9, 7); // Sealed cutoff completely blocks lateral leakage
    expect(isMassConserved(ledger)).toBe(true);
  });

  it('converges baseflow into an incised river channel via upward cascade and Dunne exfiltration', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 6 }));
    applySoilProfileToArena(arena, makeUniformColumn(6, SOIL_MATERIAL_IDS.GRAVEL, 1.0));
    buildIncisedValleyZ(arena, 10.0, 7.0);

    const init = initializeWaterTable(arena, { enabled: true, depthBelowSurfaceM: 1.5 });
    expect(init.applied).toBe(true);
    expect(init.intersectingCellCount).toBeGreaterThanOrEqual(32); // Both river columns (2 * 16)

    // River bed must be fully saturated while banks sit clearly above river bed head (7.0 m)
    const riverCell = cellIndex(16, 7, 8);
    const bankCell = cellIndex(16, 2, 8);
    expect(init.waterTableZ[bankCell]!).toBeGreaterThan(init.waterTableZ[riverCell]! + 0.3);
    for (let k = 0; k < 6; k++) {
      const idx = layerIndex(arena.cellCount, k, riverCell);
      expect(arena.layerTheta[idx]!).toBeCloseTo(arena.layerPorosity[idx]!, 6);
    }

    clearActiveTiles(arena.activeTiles);
    const carry = createSubsurfaceCarryState(arena);
    const ledger = createMassBalanceLedgerFromArena(arena);
    const ws = createLateralFlowWorkspace(arena);

    let totalExfilM3 = 0;
    let totalCascadeM3 = 0;
    for (let s = 0; s < 30; s++) {
      const res = stepLateralFlow(arena, 30.0, { carry, workspace: ws });
      totalExfilM3 += res.exfiltratedVolumeM3;
      totalCascadeM3 += res.upwardCascadeVolumeM3;
      stepPercolation(arena, 30.0, { carry });
    }
    reconcileArenaMassBalance(ledger, arena);

    expect(totalCascadeM3).toBeGreaterThan(0);
    expect(totalExfilM3).toBeGreaterThan(0.5);
    expect(arena.h[riverCell]!).toBeGreaterThan(0.01);
    expect(arena.h[bankCell]!).toBe(0);
    expect(arena.activeTiles[cellToTileIndex(16, 7, 8)]).toBe(TILE_ACTIVE);
    expect(isMassConserved(ledger)).toBe(true);
  });

  it('handles high-conductivity large timesteps stably via adaptive substepping', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 1, nLayers: 5 }));
    applySoilProfileToArena(arena, makeUniformColumn(5, SOIL_MATERIAL_IDS.GRAVEL, 1.5));
    arena.z.fill(10);

    // Step profile in bottom aquifer layer: left half saturated, right half at field capacity
    const phi = SOIL_MATERIALS[SOIL_MATERIAL_IDS.GRAVEL]!.porosity;
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 8; x++) {
        arena.layerTheta[layerIndex(arena.cellCount, 4, cellIndex(16, x, y))] = phi;
      }
    }

    const ledger = createMassBalanceLedgerFromArena(arena);
    const carry = createSubsurfaceCarryState(arena);
    const res = stepLateralFlow(arena, 300.0, { ledger, carry });

    expect(res.substepsUsed).toBeGreaterThan(1);
    expect(res.lateralVolumeM3).toBeGreaterThan(0);
    expect(isMassConserved(ledger)).toBe(true);

    // Profile across row y = 8 must remain monotone non-increasing (no diffusive overshoot)
    let prevTheta = Number.POSITIVE_INFINITY;
    for (let x = 0; x < 16; x++) {
      const theta = arena.layerTheta[layerIndex(arena.cellCount, 4, cellIndex(16, x, 8))]!;
      expect(theta).toBeLessThanOrEqual(prevTheta + 1e-6);
      expect(theta).toBeGreaterThanOrEqual(0);
      prevTheta = theta;
    }
  });
});

describe('Initial Water-Table Equilibrium (waterTableInit) & Multi-Layer Conservation', () => {
  it('produces exact flat-terrain equilibrium, supports disabled no-op, river seeding & spin-up', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 6 }));
    applySoilProfileToArena(arena, makeUniformColumn(6, SOIL_MATERIAL_IDS.SAND, 0.8));
    arena.z.fill(50.0);

    const noop = initializeWaterTable(arena, { enabled: false, depthBelowSurfaceM: 1.2 });
    expect(noop.applied).toBe(false);

    const flatRes = initializeWaterTable(arena, { enabled: true, depthBelowSurfaceM: 1.2 });
    expect(flatRes.applied).toBe(true);
    expect(flatRes.maxResidualM).toBeLessThan(1e-12);
    expect(flatRes.minWaterTableM).toBeCloseTo(48.8, 9);
    expect(flatRes.maxWaterTableM).toBeCloseTo(48.8, 9);

    const ledger = createMassBalanceLedgerFromArena(arena);
    const lat = stepLateralFlow(arena, 60, { ledger });
    const perc = stepPercolation(arena, 60, { ledger });
    expect(lat.lateralVolumeM3).toBe(0);
    expect(perc.percolatedVolumeM3).toBe(0);
    expect(isMassConserved(ledger)).toBe(true);

    // Incised valley with river seeding, capillary transition, and conservative spin-up
    buildIncisedValleyZ(arena, 12.0, 9.0);
    const carry = createSubsurfaceCarryState(arena);
    const valleyInit = initializeWaterTable(
      arena,
      { enabled: true, depthBelowSurfaceM: 1.5 },
      { vadoseMode: 'capillary_transition', seedRiverDepthM: 0.4, spinUpSteps: 5, spinUpDtSec: 10, carry },
    );
    expect(valleyInit.seededSurfaceVolumeM3).toBeGreaterThan(0);
    expect(valleyInit.spinUpMassRelativeError).toBeLessThan(MASS_BALANCE_TOLERANCE);
    expect(arena.h[cellIndex(16, 7, 8)]!).toBeGreaterThan(0);
  });

  it.each([5, 6, 8, 10])('maintains < 1e-6 mass conservation across %i layers under coupled infiltration, percolation & lateral flow', (nLayers) => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers }));
    const profile: SoilLayerTemplate[] = Array.from({ length: nLayers }, (_, k) => ({
      materialId: k === nLayers - 1 ? SOIL_MATERIAL_IDS.BEDROCK : k % 2 === 0 ? SOIL_MATERIAL_IDS.SAND : SOIL_MATERIAL_IDS.LOAM,
      thicknessM: 0.45,
    }));
    applySoilProfileToArena(arena, profile);
    buildIncisedValleyZ(arena, 15.0, 12.5);
    initializeWaterTable(arena, { enabled: true, depthBelowSurfaceM: 1.0 });
    arena.h.fill(0.03); // Storm ponding across valley

    const carry = createSubsurfaceCarryState(arena);
    const ledger = createMassBalanceLedgerFromArena(arena);
    const ws = createLateralFlowWorkspace(arena);

    for (let s = 0; s < 60; s++) {
      stepInfiltration(arena, 5.0, { carry });
      stepPercolation(arena, 5.0, { carry });
      stepLateralFlow(arena, 5.0, { carry, workspace: ws });
    }
    reconcileArenaMassBalance(ledger, arena);

    expect(ledger.relativeError).toBeLessThan(MASS_BALANCE_TOLERANCE);
    expect(isMassConserved(ledger)).toBe(true);
  });

  it('prevents Float32 trickle mass drift over 1000 slow clay lateral steps with SubsurfaceCarryState', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 }));
    applySoilProfileToArena(arena, makeUniformColumn(5, SOIL_MATERIAL_IDS.CLAY, 0.5));
    buildIncisedValleyZ(arena, 10.0, 8.0);
    const carry = createSubsurfaceCarryState(arena);
    initializeWaterTable(arena, { enabled: true, depthBelowSurfaceM: 0.6 }, { carry });

    const ledger = createMassBalanceLedgerFromArena(arena);
    const ws = createLateralFlowWorkspace(arena);
    for (let s = 0; s < 1000; s++) {
      stepLateralFlow(arena, 10.0, { carry, workspace: ws });
    }
    reconcileArenaMassBalance(ledger, arena);

    expect(ledger.relativeError).toBeLessThan(1e-7);
    expect(isMassConserved(ledger)).toBe(true);
  });

  it('validates invalid parameters, carry buffers, and workspace dimensions', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 }));
    const other = createSimStateArena(createGridConfig({ nx: 32, ny: 16, dx: 2, nLayers: 5 }));
    const wrongCarry = createSubsurfaceCarryState(other);
    const wrongWs = createLateralFlowWorkspace(other);

    expect(() => stepLateralFlow(arena, -1)).toThrow(RangeError);
    expect(() => stepLateralFlow(arena, 1, { params: { horizontalAnisotropy: 0 } })).toThrow(RangeError);
    expect(() => stepLateralFlow(arena, 1, { params: { maxSubsteps: 0 } })).toThrow(RangeError);
    expect(() => stepLateralFlow(arena, 1, { carry: wrongCarry })).toThrow(RangeError);
    expect(() => stepLateralFlow(arena, 1, { workspace: wrongWs })).toThrow(RangeError);
    expect(() => computeEquilibriumWaterTable(arena, -0.5)).toThrow(RangeError);
    expect(() => initializeWaterTable(arena, { enabled: true, depthBelowSurfaceM: 1 }, { smoothingLengthM: -1 })).toThrow(RangeError);
    expect(() => initializeWaterTable(arena, { enabled: true, depthBelowSurfaceM: 1 }, { carry: wrongCarry })).toThrow(RangeError);
  });
});
