import { describe, expect, it } from 'vitest';
import { SimEngine } from '../../src/core/engine/simEngine';
import { createUniformStorm } from '../../src/core/hydro/hyetograph';
import {
  MASS_BALANCE_TOLERANCE, computeArenaStorage, computeThroughputMassError, isMassConserved,
} from '../../src/core/hydro/massBalance';
import { collectDrainageCells } from '../../src/core/hydro/urbanDrainage';
import { cellIndex, createGridConfig, createSimStateArena, type SimStateArena } from '../../src/core/state/arena';
import { VEG_TYPES } from '../../src/core/state/vegetationSpecs';
import { CpuTsBackend } from '../../src/core/swe/stepSwe';
import { assessFloodDamage } from '../../src/core/v2/damage';
import { CELLAR_DAMAGE_THRESHOLD_M, computeDamagingCellarFraction, computeDepthAboveFloorM } from '../../src/core/v2/buildingHazard';
import { type BuildingSpec } from '../../src/core/v2/buildings';

const yieldToLoop = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** Flat sealed town square (every cell URBAN), closed walls, no soil/vegetation: rain can only pond or drain. */
function makeTownArena(n = 16, dx = 4): SimStateArena {
  const arena = createSimStateArena(createGridConfig({ nx: n, ny: n, dx, nLayers: 5 }));
  arena.landuseId.fill(VEG_TYPES.URBAN);
  arena.vegType.fill(VEG_TYPES.URBAN);
  return arena;
}

function runTown(rainMmPerHr: number, capacityMmPerHr: number | null, durationSec: number) {
  const arena = makeTownArena();
  const engine = new SimEngine({
    arena, backend: new CpuTsBackend(), hyetograph: createUniformStorm(durationSec, rainMmPerHr, 18),
    enableSubsurface: false, enableVegetation: false, enableEt: false, enableSnow: false,
    ...(capacityMmPerHr !== null ? { drainage: { capacityMmPerHr } } : {}),
  });
  return { arena, engine };
}

async function advanceInChunks(engine: SimEngine, totalSec: number, chunkSec = 300): Promise<void> {
  for (let t = 0; t < totalSec; t += chunkSec) {
    engine.advance(Math.min(chunkSec, totalSec - t));
    await yieldToLoop(); // long synchronous runs pause briefly so the worker RPC stays alive
  }
}

describe('Session 28.1: urban drainage (sewer / inlet sink)', () => {
  it('connects sealed town cells and roofs, nothing else', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 }));
    arena.landuseId[cellIndex(16, 1, 1)] = VEG_TYPES.URBAN;
    arena.buildingId[cellIndex(16, 5, 5)] = 7;
    expect(Array.from(collectDrainageCells(arena))).toEqual([cellIndex(16, 1, 1), cellIndex(16, 5, 5)]);
  });

  it('takes rain below the capacity completely; the ledger closes with its own sewer term', async () => {
    const durationSec = 1800;
    const { arena, engine } = runTown(20, 25, durationSec);
    await advanceInChunks(engine, durationSec);
    const mb = engine.getTelemetry().massBalance;
    const rainM3 = 0.020 * (durationSec / 3600) * arena.cellCount * 16;
    expect(mb.cumRainM3).toBeCloseTo(rainM3, 6);
    expect(mb.cumOutflowM3).toBe(0); // closed walls: the sewer is the only way out
    expect(mb.cumDrainageM3 / mb.cumRainM3).toBeGreaterThan(0.995);
    expect(computeArenaStorage(arena).surfaceM3).toBeLessThan(0.005 * mb.cumRainM3);
    expect(isMassConserved(mb, MASS_BALANCE_TOLERANCE)).toBe(true);
    expect(computeThroughputMassError(mb)).toBeLessThan(MASS_BALANCE_TOLERANCE);
    expect(engine.getDrainageState()).toMatchObject({ capacityMmPerHr: 25, connectedCells: arena.cellCount });
  });

  it('ponds again once the rain is heavier than the sewer can take', async () => {
    const durationSec = 1800;
    const { arena, engine } = runTown(60, 25, durationSec);
    await advanceInChunks(engine, durationSec);
    const mb = engine.getTelemetry().massBalance;
    const areaM2 = arena.cellCount * 16;
    const expectedDrainM3 = 0.025 * (durationSec / 3600) * areaM2;
    // The sewer runs at its capacity; the excess (60 - 25 mm/h) stays on the street.
    expect(mb.cumDrainageM3).toBeGreaterThan(0.97 * expectedDrainM3);
    expect(mb.cumDrainageM3).toBeLessThan(1.0001 * expectedDrainM3);
    const pondedDepthM = computeArenaStorage(arena).surfaceM3 / areaM2;
    expect(pondedDepthM).toBeGreaterThan(0.017);
    expect(pondedDepthM).toBeLessThan(0.0176);
    expect(isMassConserved(mb, MASS_BALANCE_TOLERANCE)).toBe(true);
    expect(computeThroughputMassError(mb)).toBeLessThan(MASS_BALANCE_TOLERANCE);

    // After the storm the sewer empties the street at its capacity: ~17.5 mm need ~42 min.
    await advanceInChunks(engine, 3000);
    const after = engine.getTelemetry().massBalance;
    expect(computeArenaStorage(arena).surfaceM3 / areaM2).toBeLessThan(1e-4);
    expect(isMassConserved(after, MASS_BALANCE_TOLERANCE)).toBe(true);
  });

  it('without a sewer (no drainage spec) the old behaviour is unchanged: everything ponds', async () => {
    const { arena, engine } = runTown(20, null, 600);
    await advanceInChunks(engine, 600);
    const mb = engine.getTelemetry().massBalance;
    expect(mb.cumDrainageM3).toBe(0);
    expect(computeArenaStorage(arena).surfaceM3).toBeCloseTo(mb.cumRainM3, 3);
  });

  it('roof water goes into the sewer instead of the own cellar', async () => {
    const run = async (capacity: number | null) => {
      const arena = makeTownArena(16, 2);
      const footprint: Array<readonly [number, number]> = [];
      for (let y = 6; y < 10; y++) for (let x = 6; x < 10; x++) footprint.push([x, y]);
      const spec: BuildingSpec = { id: 1, footprintCells: footprint, stories: 2, resilienceThreshold: 100, sillHeightM: 0.005 };
      const engine = new SimEngine({
        arena, backend: new CpuTsBackend(), buildings: [spec], hyetograph: createUniformStorm(1800, 20, 18),
        enableSubsurface: false, enableVegetation: false, enableEt: false, enableSnow: false,
        ...(capacity !== null ? { drainage: { capacityMmPerHr: capacity } } : {}),
      });
      await advanceInChunks(engine, 1800);
      const mb = engine.getTelemetry().massBalance;
      expect(isMassConserved(mb, MASS_BALANCE_TOLERANCE)).toBe(true);
      return { cellarM3: engine.getHydroDiagnostics().cellarStorageM3, arena, engine };
    };
    const without = await run(null);
    const withSewer = await run(25);
    expect(without.cellarM3).toBeGreaterThan(0.5);
    expect(withSewer.cellarM3).toBeLessThan(1e-6);
    const damage = assessFloodDamage(withSewer.arena, withSewer.engine.getBuildings());
    expect(damage.affectedBuildingCount).toBe(0);
  });

  it('a rain film on the uphill side of a house on a slope is not metres above its floor', () => {
    expect(computeDepthAboveFloorM(102, 0.001, 100)).toBe(0.001); // uphill cell 2 m above the floor: 1 mm stays 1 mm
    expect(computeDepthAboveFloorM(99.5, 0.8, 100)).toBeCloseTo(0.3, 12); // downhill: water must rise to the floor
    expect(computeDepthAboveFloorM(99.5, 0.4, 100)).toBe(0);
  });

  it('cellar water counts as damage only from 10 cm standing water', () => {
    const area = 100; const cap = 220;
    expect(computeDamagingCellarFraction(0.5, cap, area)).toBe(0); // 5 mm on the cellar floor
    expect(computeDamagingCellarFraction(CELLAR_DAMAGE_THRESHOLD_M * area * 0.99, cap, area)).toBe(0);
    expect(computeDamagingCellarFraction(CELLAR_DAMAGE_THRESHOLD_M * area, cap, area)).toBeCloseTo(10 / cap, 12);
    expect(computeDamagingCellarFraction(500, cap, area)).toBe(1);
    expect(computeDamagingCellarFraction(5, 0, area)).toBe(0);
  });
});
