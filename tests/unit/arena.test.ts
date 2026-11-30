import { describe, expect, it } from 'vitest';
import {
  isValidSweStepResult,
  type BoundarySpec,
  type ComputeBackend,
} from '../../src/core/engine/computeBackend';
import {
  DEFAULT_MANNING_N,
  DEFAULT_SUBSURFACE_LAYERS,
  NO_BARRIER,
  NO_BUILDING,
  TILE_SIZE,
  barrierXIndex,
  barrierYIndex,
  cellIndex,
  clearScratchBuffers,
  createGridConfig,
  createSimStateArena,
  estimateArenaByteLength,
  getArenaByteLength,
  layerIndex,
  resetDynamicState,
} from '../../src/core/state/arena';
import {
  DEFAULT_SOIL_PROFILES,
  SOIL_MATERIALS,
  SOIL_MATERIAL_IDS,
  applySoilProfileToArena,
  applySoilProfileToCell,
  getSoilMaterial,
} from '../../src/core/state/soilProfiles';
import {
  TILE_ACTIVE,
  TILE_INACTIVE,
  activateAllTiles,
  cellToTileCoords,
  cellToTileIndex,
  clearActiveTiles,
  countActiveTiles,
  getActiveTileFraction,
  getTileGridDims,
  markCellActive,
  markRectActive,
  rebuildActiveTiles,
  tileIndex,
} from '../../src/core/state/tileMask';

describe('SimStateArena memory layout and validation', () => {
  it('allocates exact SoA TypedArray lengths and safe defaults', () => {
    const config = createGridConfig({ nx: 32, ny: 48, dx: 2 });
    expect(config.nLayers).toBe(DEFAULT_SUBSURFACE_LAYERS);
    expect(config.tileSize).toBe(TILE_SIZE);

    const arena = createSimStateArena(config);
    const cellCount = 32 * 48;
    const layerCells = 6 * cellCount;

    expect(arena.cellCount).toBe(cellCount);
    expect(arena.z.length).toBe(cellCount);
    expect(arena.h.length).toBe(cellCount);
    expect(arena.qx.length).toBe(cellCount);
    expect(arena.qy.length).toBe(cellCount);
    expect(arena.manningN.length).toBe(cellCount);
    expect(arena.barrierX.length).toBe((32 + 1) * 48);
    expect(arena.barrierY.length).toBe(32 * (48 + 1));
    expect(arena.layerDz.length).toBe(layerCells);
    expect(arena.layerPorosity.length).toBe(layerCells);
    expect(arena.layerKs.length).toBe(layerCells);
    expect(arena.layerTheta.length).toBe(layerCells);
    expect(arena.layerMatId.length).toBe(layerCells);
    expect(arena.activeTiles.length).toBe((32 / 16) * (48 / 16));
    expect(arena.buildingId.length).toBe(cellCount);
    expect(arena.scratchFluxH.length).toBe(cellCount);

    expect(arena.manningN[0]).toBeCloseTo(DEFAULT_MANNING_N, 6);
    expect(arena.barrierX[0]).toBe(NO_BARRIER);
    expect(arena.barrierY[arena.barrierY.length - 1]).toBe(NO_BARRIER);
    expect(arena.buildingId[0]).toBe(NO_BUILDING);
    expect(arena.h[0]).toBe(0);
    expect(getArenaByteLength(arena)).toBe(estimateArenaByteLength(config));
  });

  it('rejects invalid GridConfig dimensions, dx, and layer counts', () => {
    expect(() => createGridConfig({ nx: 30, ny: 32, dx: 2 })).toThrow(RangeError);
    expect(() => createGridConfig({ nx: 0, ny: 32, dx: 2 })).toThrow(RangeError);
    expect(() => createGridConfig({ nx: 32, ny: 32, dx: 0 })).toThrow(RangeError);
    expect(() => createGridConfig({ nx: 32, ny: 32, dx: -1 })).toThrow(RangeError);
    expect(() => createGridConfig({ nx: 32, ny: 32, dx: 2, nLayers: 4 })).toThrow(RangeError);
    expect(() => createGridConfig({ nx: 32, ny: 32, dx: 2, nLayers: 11 })).toThrow(RangeError);
  });

  it('computes consistent cell, layer-major, and face barrier indices', () => {
    expect(cellIndex(32, 5, 3)).toBe(3 * 32 + 5);
    expect(layerIndex(1024, 4, 17)).toBe(4 * 1024 + 17);
    expect(barrierXIndex(32, 32, 2)).toBe(2 * 33 + 32);
    expect(barrierYIndex(32, 5, 48)).toBe(48 * 32 + 5);
  });

  it('resets dynamic water and scratch fields without erasing static terrain or soil', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 1 }));
    arena.z[10] = 42.5;
    arena.manningN[10] = 0.08;
    arena.h[10] = 1.2;
    arena.qx[10] = 0.5;
    arena.cumInfil[10] = 0.03;
    arena.canopyStorage[10] = 0.002;
    arena.snowSwe[10] = 0.1;
    arena.scratchFluxH[10] = 0.4;
    arena.activeTiles[0] = TILE_ACTIVE;

    clearScratchBuffers(arena);
    expect(arena.scratchFluxH[10]).toBe(0);
    expect(arena.h[10]).toBeCloseTo(1.2, 6);

    resetDynamicState(arena);
    expect(arena.h[10]).toBe(0);
    expect(arena.qx[10]).toBe(0);
    expect(arena.cumInfil[10]).toBe(0);
    expect(arena.canopyStorage[10]).toBe(0);
    expect(arena.snowSwe[10]).toBe(0);
    expect(arena.activeTiles[0]).toBe(TILE_INACTIVE);
    expect(arena.z[10]).toBeCloseTo(42.5, 6);
    expect(arena.manningN[10]).toBeCloseTo(0.08, 6);
  });

  it('keeps 256^2 Pi-5 arena memory compact and matches architecture budget', () => {
    const pi5Config = createGridConfig({ nx: 256, ny: 256, dx: 2, nLayers: 6 });
    const bytes = estimateArenaByteLength(pi5Config);
    expect(bytes).toBeLessThan(15 * 1024 * 1024);
  });
});

describe('16x16 active-tile mask', () => {
  it('flags wet tiles plus cardinal 1-tile halo without cascading dilation', () => {
    const config = createGridConfig({ nx: 64, ny: 64, dx: 2 });
    const arena = createSimStateArena(config);
    const dims = getTileGridDims(config);
    expect(dims).toEqual({ tilesX: 4, tilesY: 4, tileCount: 16, tileSize: 16 });
    expect(cellToTileCoords(20, 35)).toEqual([1, 2]);
    expect(cellToTileIndex(64, 20, 35)).toBe(tileIndex(4, 1, 2));

    // Completely dry -> 0 active tiles
    expect(rebuildActiveTiles(arena)).toBe(0);
    expect(getActiveTileFraction(arena.activeTiles)).toBe(0);

    // Single wet cell in tile (1, 1) -> activates (1,1) + 4 cardinal neighbors = 5 tiles
    arena.h[cellIndex(64, 18, 20)] = 0.05;
    const countCardinal = rebuildActiveTiles(arena, { halo: 'cardinal' });
    expect(countCardinal).toBe(5);
    expect(countActiveTiles(arena.activeTiles)).toBe(5);
    expect(arena.activeTiles[tileIndex(4, 1, 1)]).toBe(TILE_ACTIVE);
    expect(arena.activeTiles[tileIndex(4, 0, 1)]).toBe(TILE_ACTIVE);
    expect(arena.activeTiles[tileIndex(4, 2, 1)]).toBe(TILE_ACTIVE);
    expect(arena.activeTiles[tileIndex(4, 1, 0)]).toBe(TILE_ACTIVE);
    expect(arena.activeTiles[tileIndex(4, 1, 2)]).toBe(TILE_ACTIVE);
    expect(arena.activeTiles[tileIndex(4, 0, 0)]).toBe(TILE_INACTIVE);
    expect(arena.activeTiles[tileIndex(4, 3, 1)]).toBe(TILE_INACTIVE);

    // Moore halo activates 3x3 block = 9 tiles
    expect(rebuildActiveTiles(arena, { halo: 'moore' })).toBe(9);
    expect(arena.activeTiles[tileIndex(4, 0, 0)]).toBe(TILE_ACTIVE);
    expect(arena.activeTiles[tileIndex(4, 3, 3)]).toBe(TILE_INACTIVE);

    // No halo activates only core tile = 1 tile
    expect(rebuildActiveTiles(arena, { halo: 'none' })).toBe(1);
    expect(rebuildActiveTiles(arena, { forceAllActive: true })).toBe(16);

    clearActiveTiles(arena.activeTiles);
    expect(countActiveTiles(arena.activeTiles)).toBe(0);
    markCellActive(arena, 0, 0, 'cardinal');
    expect(countActiveTiles(arena.activeTiles)).toBe(3); // corner + 2 in-bounds neighbors
    markRectActive(arena, 48, 48, 63, 63, 'none');
    expect(countActiveTiles(arena.activeTiles)).toBe(4);
    expect(activateAllTiles(arena.activeTiles)).toBe(16);
  });
});

describe('Soil profiles and ComputeBackend contract', () => {
  it('enforces physical hydraulic bounds on every built-in soil material', () => {
    expect(SOIL_MATERIALS.length).toBeGreaterThanOrEqual(10);
    for (let i = 0; i < SOIL_MATERIALS.length; i++) {
      const m = SOIL_MATERIALS[i]!;
      expect(m.id).toBe(i);
      expect(m.porosity).toBeGreaterThan(0);
      expect(m.porosity).toBeLessThanOrEqual(1);
      expect(m.residualTheta).toBeGreaterThanOrEqual(0);
      expect(m.residualTheta).toBeLessThanOrEqual(m.wiltingPoint);
      expect(m.wiltingPoint).toBeLessThanOrEqual(m.fieldCapacity);
      expect(m.fieldCapacity).toBeLessThan(m.porosity);
      expect(m.ks).toBeGreaterThanOrEqual(0);
      expect(m.suctionHeadM).toBeGreaterThanOrEqual(0);
      expect(m.brooksCoreyLambda).toBeGreaterThan(0);
    }
    expect(() => getSoilMaterial(99)).toThrow(RangeError);
  });

  it('writes soil profiles in layer-major order for arena and single-cell overrides', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 6 }));
    const valley = DEFAULT_SOIL_PROFILES.alluvialValley!;
    applySoilProfileToArena(arena, valley.layers);

    const loam = getSoilMaterial(SOIL_MATERIAL_IDS.LOAM);
    expect(arena.layerMatId[layerIndex(arena.cellCount, 0, 0)]).toBe(SOIL_MATERIAL_IDS.LOAM);
    expect(arena.layerDz[layerIndex(arena.cellCount, 0, 255)]).toBeCloseTo(0.25, 6);
    expect(arena.layerTheta[layerIndex(arena.cellCount, 0, 42)]).toBeCloseTo(loam.fieldCapacity, 5);
    expect(arena.layerMatId[layerIndex(arena.cellCount, 5, 42)]).toBe(SOIL_MATERIAL_IDS.BEDROCK);

    // Override single cell with saturated clay top layer
    const custom = valley.layers.map((layer, idx) =>
      idx === 0
        ? { materialId: SOIL_MATERIAL_IDS.CLAY, thicknessM: 0.3, initialSaturation: 1.0 }
        : layer,
    );
    applySoilProfileToCell(arena, 7, custom);
    const clay = getSoilMaterial(SOIL_MATERIAL_IDS.CLAY);
    expect(arena.layerMatId[layerIndex(arena.cellCount, 0, 7)]).toBe(SOIL_MATERIAL_IDS.CLAY);
    expect(arena.layerTheta[layerIndex(arena.cellCount, 0, 7)]).toBeCloseTo(clay.porosity, 5);
    expect(arena.layerMatId[layerIndex(arena.cellCount, 0, 8)]).toBe(SOIL_MATERIAL_IDS.LOAM);

    // Mismatched layer count throws
    expect(() => applySoilProfileToArena(arena, valley.layers.slice(0, 5))).toThrow(RangeError);
  });

  it('validates ComputeBackend step contract cleanly', () => {
    const boundaries: BoundarySpec[] = [
      { side: 'W', rangeStart: 0, rangeEnd: 15, type: 'inflow', series: [{ tSec: 0, value: 2 }] },
      { side: 'E', rangeStart: 0, rangeEnd: 15, type: 'open' },
    ];
    let initialized = false;
    const stubBackend: ComputeBackend = {
      id: 'cpu-ts',
      init(_arena, specs) {
        initialized = specs.length === 2;
      },
      stepSwe(_arena, dtMax) {
        return { dtUsed: Math.min(dtMax, 0.25), maxVel: 0.5 };
      },
    };

    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 1 }));
    stubBackend.init(arena, boundaries);
    expect(initialized).toBe(true);
    const res = stubBackend.stepSwe(arena, 1.0);
    expect(isValidSweStepResult(res, 1.0)).toBe(true);
    expect(isValidSweStepResult({ dtUsed: 1.5, maxVel: 0 }, 1.0)).toBe(false);
    expect(isValidSweStepResult({ dtUsed: Number.NaN, maxVel: 0 }, 1.0)).toBe(false);
  });
});
