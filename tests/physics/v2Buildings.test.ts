import { describe, expect, it } from 'vitest';
import { type BoundarySpec } from '../../src/core/engine/computeBackend';
import { SimEngine } from '../../src/core/engine/simEngine';
import { createUniformStorm } from '../../src/core/hydro/hyetograph';
import {
  MASS_BALANCE_TOLERANCE,
  computeArenaStorage,
  computeThroughputMassError,
  createMassBalanceLedger,
  isMassConserved,
  updateMassBalance,
} from '../../src/core/hydro/massBalance';
import {
  NO_BARRIER,
  NO_BUILDING,
  barrierXIndex,
  barrierYIndex,
  cellIndex,
  createGridConfig,
  createSimStateArena,
} from '../../src/core/state/arena';
import { DEFAULT_SOIL_PROFILES, applySoilProfileToArena } from '../../src/core/state/soilProfiles';
import { CpuTsBackend } from '../../src/core/swe/stepSwe';
import {
  clearBuildingSystem,
  computeBuildingFloodLoad,
  createBuildingSystem,
  getTotalCellarVolumeM3,
  resetBuildingSystem,
  stepBuildings,
  type BuildingSpec,
} from '../../src/core/v2/buildings';

function rectCells(x0: number, y0: number, w: number, h: number): Array<readonly [number, number]> {
  const cells: Array<readonly [number, number]> = [];
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) cells.push([x, y]);
  }
  return cells;
}

describe('Gate 5 (v2): Building Edge Blocking, Virtual Cellar Seepage & Structural Collapse', () => {
  it('blocks surface flow around building footprints with zero leakage and preserves Lake-at-Rest', () => {
    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 }));
    const { nx } = arena.config;
    // Place a pre-existing floodwall on one face to confirm base-barrier preservation on clear.
    const existingWallFace = barrierXIndex(nx, 7, 7);
    arena.barrierX[existingWallFace] = 1.25;

    const footprint = rectCells(7, 7, 2, 2);
    const footprintSet = new Set(footprint.map(([x, y]) => cellIndex(nx, x, y)));
    for (let i = 0; i < arena.cellCount; i++) {
      arena.h[i] = footprintSet.has(i) ? 0 : 1.5;
    }

    const spec: BuildingSpec = { id: 10, footprintCells: footprint, stories: 2, hasCellar: false, resilienceThreshold: 100 };
    const engine = new SimEngine({
      arena, buildings: [spec], enableSubsurface: false, enableVegetation: false, enableEt: false,
    });

    // Verify buildingId assignment, 8 perimeter walls raised, and 4 interior footprint faces left open.
    for (const [x, y] of footprint) expect(arena.buildingId[cellIndex(nx, x, y)]).toBe(10);
    expect(arena.buildingId[cellIndex(nx, 6, 7)]).toBe(NO_BUILDING);
    expect(arena.barrierX[barrierXIndex(nx, 7, 7)]).toBeGreaterThan(5.0);
    expect(arena.barrierX[barrierXIndex(nx, 9, 7)]).toBeGreaterThan(5.0);
    expect(arena.barrierX[barrierXIndex(nx, 8, 7)]).toBe(NO_BARRIER); // interior face
    expect(arena.barrierY[barrierYIndex(nx, 7, 8)]).toBe(NO_BARRIER); // interior face

    engine.advance(30);

    for (const idx of footprintSet) expect(arena.h[idx]).toBe(0);
    for (let i = 0; i < arena.cellCount; i++) {
      if (!footprintSet.has(i)) {
        expect(arena.h[i]).toBeCloseTo(1.5, 5);
        expect(Math.abs(arena.qx[i]!)).toBeLessThan(1e-6);
        expect(Math.abs(arena.qy[i]!)).toBeLessThan(1e-6);
      }
    }
    const mb = engine.getTelemetry().massBalance;
    expect(isMassConserved(mb, MASS_BALANCE_TOLERANCE)).toBe(true);

    // Clearing buildings restores buildingId and preserves the original floodwall crest.
    engine.setBuildings([]);
    for (const [x, y] of footprint) expect(arena.buildingId[cellIndex(nx, x, y)]).toBe(NO_BUILDING);
    expect(arena.barrierX[existingWallFace]).toBeCloseTo(1.25, 6);
    expect(arena.barrierX[barrierXIndex(nx, 9, 7)]).toBe(NO_BARRIER);
  });

  it('fills virtual cellars via orifice seepage only above sillHeight, caps at capacity, and conserves mass < 1e-6', () => {
    const cfg = createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 });
    const footprint = rectCells(7, 7, 2, 2);
    const footprintSet = new Set(footprint.map(([x, y]) => cellIndex(cfg.nx, x, y)));

    // 1) Below sillHeight -> zero seepage.
    const lowArena = createSimStateArena(cfg);
    for (let i = 0; i < lowArena.cellCount; i++) lowArena.h[i] = footprintSet.has(i) ? 0 : 0.12;
    const lowEngine = new SimEngine({
      arena: lowArena,
      buildings: [{ id: 1, footprintCells: footprint, sillHeightM: 0.2, cellarCapacityM3: 10, seepageCoeff: 0.02 }],
      enableSubsurface: false, enableVegetation: false, enableEt: false,
    });
    lowEngine.advance(20);
    expect(lowEngine.getBuildings()[0]!.cellarVolumeM3).toBe(0);
    expect(isMassConserved(lowEngine.getTelemetry().massBalance, MASS_BALANCE_TOLERANCE)).toBe(true);

    // 2) Above sillHeight -> monotonic orifice seepage up to cellarCapacityM3, exact mass conservation.
    const arena = createSimStateArena(cfg);
    for (let i = 0; i < arena.cellCount; i++) arena.h[i] = footprintSet.has(i) ? 0 : 1.0;
    const engine = new SimEngine({
      arena,
      buildings: [{
        id: 2, footprintCells: footprint, sillHeightM: 0.2, cellarCapacityM3: 12.0,
        seepageCoeff: 0.02, resilienceThreshold: 100,
      }],
      enableSubsurface: false, enableVegetation: false, enableEt: false,
    });

    const initSurfaceM3 = computeArenaStorage(arena).surfaceM3;
    engine.advance(10);
    const midVol = engine.getBuildings()[0]!.cellarVolumeM3;
    expect(midVol).toBeGreaterThan(2.0);
    expect(midVol).toBeLessThanOrEqual(12.0);
    expect(isMassConserved(engine.getTelemetry().massBalance, MASS_BALANCE_TOLERANCE)).toBe(true);

    engine.advance(90);
    const b = engine.getBuildings()[0]!;
    expect(b.cellarVolumeM3).toBeCloseTo(12.0, 5);
    expect(b.cellarVolumeM3).toBeLessThanOrEqual(12.0 + 1e-9);
    const finalSurfaceM3 = computeArenaStorage(arena).surfaceM3;
    expect(initSurfaceM3 - finalSurfaceM3).toBeCloseTo(12.0, 4);
    for (const idx of footprintSet) expect(arena.h[idx]).toBe(0);

    const diag = engine.getHydroDiagnostics();
    expect(diag.cellarStorageM3).toBeCloseTo(12.0, 5);
    expect(diag.cumCellarSeepageM3).toBeCloseTo(12.0, 5);
    expect(isMassConserved(diag.massBalance, MASS_BALANCE_TOLERANCE)).toBe(true);
  });

  it('triggers structural h*v collapse under flash flood, opens barriers, and releases cellar water conservatively', () => {
    const cfg = createGridConfig({ nx: 32, ny: 16, dx: 2, nLayers: 5 });
    const arena = createSimStateArena(cfg);
    const { nx, ny, dx } = cfg;
    // Sloped chute (2%) carrying a high-momentum dam-break bore toward two buildings.
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const idx = cellIndex(nx, x, y);
        arena.z[idx] = 5.0 - x * dx * 0.02;
        if (x < 8) arena.h[idx] = 2.6;
      }
    }
    arena.manningN.fill(0.02);

    // Weak residential house in upper lane (should collapse & release 24 m^3 cellar water).
    const weakCells = rectCells(14, 3, 2, 2);
    // Reinforced concrete shelter in lower lane (should survive & stay dry inside).
    const strongCells = rectCells(14, 11, 2, 2);

    const buildings: BuildingSpec[] = [
      {
        id: 1, footprintCells: weakCells, occupancy: 'residential', resilienceThreshold: 2.0,
        cellarCapacityM3: 30, initialCellarVolumeM3: 24, sillHeightM: 0.1, seepageCoeff: 0.015,
      },
      {
        id: 2, footprintCells: strongCells, occupancy: 'infrastructure', resilienceThreshold: 80.0,
        hasCellar: false,
      },
    ];
    const boundaries: BoundarySpec[] = [{ side: 'E', rangeStart: 0, rangeEnd: ny - 1, type: 'open' }];

    const engine = new SimEngine({
      arena, boundaries, buildings, enableSubsurface: false, enableVegetation: false, enableEt: false,
    });

    engine.advance(25);

    const [weak, strong] = engine.getBuildings();
    expect(weak!.structuralState).toBe('collapsed');
    expect(weak!.collapsedAtSec).not.toBeNull();
    expect(weak!.maxFloodLoad).toBeGreaterThan(weak!.resilienceThreshold);
    expect(weak!.cellarVolumeM3).toBe(0);

    // Collapsed building's perimeter barriers are cleared and surface water flows through its footprint.
    for (const f of weak!.perimeterFaces) {
      const val = f.axis === 'x' ? arena.barrierX[f.faceIndex] : arena.barrierY[f.faceIndex];
      expect(val).toBe(NO_BARRIER);
    }
    const weakFootprintMaxH = Math.max(...Array.from(weak!.footprintIndices, (idx) => arena.h[idx]!));
    expect(weakFootprintMaxH).toBeGreaterThan(0.2);

    // Reinforced building survived intact/damaged and kept its interior dry.
    expect(strong!.structuralState).not.toBe('collapsed');
    for (const idx of strong!.footprintIndices) expect(arena.h[idx]).toBe(0);

    const diag = engine.getHydroDiagnostics();
    expect(diag.collapsedBuildingCount).toBe(1);
    expect(diag.cumCellarReleaseM3).toBeGreaterThanOrEqual(24.0);
    expect(diag.cellarStorageM3).toBe(0);
    expect(isMassConserved(diag.massBalance, MASS_BALANCE_TOLERANCE)).toBe(true);
    expect(computeThroughputMassError(diag.massBalance)).toBeLessThan(MASS_BALANCE_TOLERANCE);
  });

  it('enforces c_v*h*v^2 high-velocity criterion, damage state progression, and shared row-house walls', () => {
    // Direct check: h = 0.6 m, v = 4.0 m/s -> h*v = 2.4 < 4.0, but 0.5*h*v^2 = 4.8 > 4.0!
    const loadInfo = computeBuildingFloodLoad(0.6, 0.6 * 4.0, 0, 0.5);
    expect(loadInfo.speedMs).toBeCloseTo(4.0, 6);
    expect(loadInfo.load).toBeCloseTo(4.8, 6);

    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 }));
    const { nx } = arena.config;
    // Two touching 1x2 row-houses sharing X-face at x = 8, y in [6, 7].
    const sys = createBuildingSystem(arena, [
      { id: 1, footprintCells: rectCells(7, 6, 1, 2), resilienceThreshold: 4.0, damageRatioThreshold: 0.5, cellarCapacityM3: 10, initialCellarVolumeM3: 8 },
      { id: 2, footprintCells: rectCells(8, 6, 1, 2), resilienceThreshold: 20.0, damageRatioThreshold: 0.5, hasCellar: false },
    ]);
    const sharedFace = barrierXIndex(nx, 8, 6);
    const outerWestFace = barrierXIndex(nx, 7, 6);
    const ledger = createMassBalanceLedger(computeArenaStorage(arena).totalM3 + getTotalCellarVolumeM3(sys));

    // Step 1: Moderate load (h = 1.0, u = 2.2 -> load = 2.42 in [2.0, 4.0]) -> damaged, NOT collapsed.
    const westIdx = cellIndex(nx, 6, 6);
    arena.h[westIdx] = 1.0;
    arena.qx[westIdx] = 2.2;
    const midLedger = createMassBalanceLedger(computeArenaStorage(arena).totalM3 + getTotalCellarVolumeM3(sys));
    stepBuildings(arena, sys, 0.5, { simTimeSec: 1 });
    expect(sys.byId.get(1)!.structuralState).toBe('damaged');
    expect(arena.barrierX[outerWestFace]).toBeGreaterThan(5.0);
    updateMassBalance(midLedger, computeArenaStorage(arena).totalM3 + getTotalCellarVolumeM3(sys));
    expect(isMassConserved(midLedger, MASS_BALANCE_TOLERANCE)).toBe(true);

    // Step 2: High-velocity jet (h = 0.6, u = 4.0 -> 0.5*h*v^2 = 4.8 > 4.0) collapses Building 1 only.
    arena.h[westIdx] = 0.6;
    arena.qx[westIdx] = 0.6 * 4.0;
    const preCollapseTotal = computeArenaStorage(arena).totalM3 + getTotalCellarVolumeM3(sys);
    const res = stepBuildings(arena, sys, 0.5, { simTimeSec: 2 });
    expect(res.newlyCollapsedIds).toEqual([1]);
    expect(sys.byId.get(1)!.structuralState).toBe('collapsed');
    expect(sys.byId.get(2)!.structuralState).toBe('intact');
    expect(arena.barrierX[outerWestFace]).toBe(NO_BARRIER);
    // Shared wall between collapsed Building 1 and standing Building 2 remains intact!
    expect(arena.barrierX[sharedFace]).toBeGreaterThan(5.0);

    // Exact standalone (non-carry) cellar water release conservation.
    const postCollapseTotal = computeArenaStorage(arena).totalM3 + getTotalCellarVolumeM3(sys);
    expect(Math.abs(postCollapseTotal - preCollapseTotal) / preCollapseTotal).toBeLessThan(MASS_BALANCE_TOLERANCE);

    // Step 3: Extreme surge inside Building 1's collapsed footprint collapses Building 2 -> shared wall opens!
    const b1Idx = cellIndex(nx, 7, 6);
    arena.h[b1Idx] = 2.0;
    arena.qx[b1Idx] = 16.0; // v = 8 m/s -> load = 64 > 20
    const res2 = stepBuildings(arena, sys, 0.5, { simTimeSec: 3 });
    expect(res2.newlyCollapsedIds).toEqual([2]);
    expect(arena.barrierX[sharedFace]).toBe(NO_BARRIER);

    // Reset restores both buildings & barriers cleanly.
    resetBuildingSystem(arena, sys);
    expect(sys.byId.get(1)!.structuralState).toBe('intact');
    expect(sys.byId.get(1)!.cellarVolumeM3).toBe(8);
    expect(arena.barrierX[outerWestFace]).toBeGreaterThan(5.0);
    expect(arena.barrierX[sharedFace]).toBeGreaterThan(5.0);
    clearBuildingSystem(arena, sys);
    expect(ledger.initialStorageM3).toBe(8);
  });

  it('couples conservatively with full SimEngine (subsurface, rain, CpuTsBackend) and validates bad specs', () => {
    const cfg = createGridConfig({ nx: 32, ny: 16, dx: 2, nLayers: 6 });
    const arena = createSimStateArena(cfg);
    const { nx, ny, dx } = cfg;
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) arena.z[cellIndex(nx, x, y)] = 4.0 - x * dx * 0.015;
    }
    applySoilProfileToArena(arena, DEFAULT_SOIL_PROFILES.alluvialValley!.layers);

    const boundaries: BoundarySpec[] = [
      { side: 'W', rangeStart: 4, rangeEnd: 11, type: 'inflow', series: [{ tSec: 0, value: 45 }, { tSec: 40, value: 45 }] },
      { side: 'E', rangeStart: 0, rangeEnd: ny - 1, type: 'open' },
    ];
    const engine = new SimEngine({
      arena,
      boundaries,
      backend: new CpuTsBackend(),
      hyetograph: createUniformStorm(40, 36, 18),
      buildings: [
        { id: 1, footprintCells: rectCells(10, 6, 2, 2), resilienceThreshold: 1.8, cellarCapacityM3: 18, sillHeightM: 0.1, seepageCoeff: 0.02 },
        { id: 2, footprintCells: rectCells(20, 6, 2, 2), resilienceThreshold: 30.0, cellarCapacityM3: 18, sillHeightM: 0.1, seepageCoeff: 0.02 },
      ],
      dtSubSec: 2,
      dtSlowSec: 10,
    });

    engine.advance(30);
    const diag = engine.getHydroDiagnostics();
    expect(engine.getBuildings()[0]!.structuralState).toBe('collapsed');
    expect(engine.getBuildings()[1]!.structuralState).not.toBe('collapsed');
    expect(diag.cumCellarSeepageM3).toBeGreaterThan(0);
    expect(isMassConserved(diag.massBalance, MASS_BALANCE_TOLERANCE)).toBe(true);
    expect(computeThroughputMassError(diag.massBalance)).toBeLessThan(MASS_BALANCE_TOLERANCE);

    // Verify all surface depths and cellar volumes remain finite and non-negative.
    for (let i = 0; i < arena.cellCount; i++) {
      expect(Number.isFinite(arena.h[i]!)).toBe(true);
      expect(arena.h[i]!).toBeGreaterThanOrEqual(0);
    }

    // Spec validation guards.
    const badArena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 }));
    expect(() => createBuildingSystem(badArena, [{ id: -1, footprintCells: [[2, 2]] }])).toThrow(RangeError);
    expect(() => createBuildingSystem(badArena, [{ id: 1, footprintCells: [[20, 2]] }])).toThrow(RangeError);
    expect(() => createBuildingSystem(badArena, [
      { id: 1, footprintCells: [[2, 2]] },
      { id: 2, footprintCells: [[2, 2]] },
    ])).toThrow(RangeError);
    expect(() => createBuildingSystem(badArena, [{ id: 3, footprintCells: [[5, 5]], cellarCapacityM3: 5, initialCellarVolumeM3: 6 }])).toThrow(RangeError);
  });

  it('P1-2 & P2-2: collapse opens cellar as a pit (WSE <= outside level) and intact roofs drain to exterior gutters', () => {
    const cfg = createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 5 });
    const arena = createSimStateArena(cfg);
    arena.z.fill(10.0);
    const footprint = rectCells(7, 7, 2, 2);
    const sys = createBuildingSystem(arena, [{
      id: 1, footprintCells: footprint, occupancy: 'residential', cellarDepthM: 2.2,
      initialCellarVolumeM3: 4 * 4 * 2.2, resilienceThreshold: 4.0,
    }]);
    const adj = cellIndex(16, 6, 7);
    arena.h[adj] = 0.8; arena.qx[adj] = 0.8 * 6.0;
    const preMass = computeArenaStorage(arena).totalM3 + getTotalCellarVolumeM3(sys);
    const res = stepBuildings(arena, sys, 0.5, { simTimeSec: 5 });
    expect(res.newlyCollapsedIds).toEqual([1]);
    expect(res.terrainChanged).toBe(true);
    const outsideWse = arena.z[adj]! + arena.h[adj]!;
    for (const [x, y] of footprint) {
      const idx = cellIndex(16, x, y);
      expect(arena.z[idx]).toBeCloseTo(7.8, 5);
      expect(arena.z[idx]! + arena.h[idx]!).toBeLessThanOrEqual(outsideWse + 1e-5);
    }
    const postMass = computeArenaStorage(arena).totalM3 + getTotalCellarVolumeM3(sys);
    expect(Math.abs(postMass - preMass) / preMass).toBeLessThan(MASS_BALANCE_TOLERANCE);

    const rainArena = createSimStateArena(cfg);
    rainArena.z.fill(10.0);
    const rainEngine = new SimEngine({
      arena: rainArena, hyetograph: createUniformStorm(120, 60, 15),
      buildings: [{ id: 1, footprintCells: footprint, resilienceThreshold: 100, hasCellar: false }],
      enableSubsurface: false, enableVegetation: false, enableEt: false,
    });
    rainEngine.advance(120);
    for (const [x, y] of footprint) expect(rainArena.h[cellIndex(16, x, y)]).toBeLessThan(1e-4);
    expect(isMassConserved(rainEngine.getTelemetry().massBalance, MASS_BALANCE_TOLERANCE)).toBe(true);
  });
});
