import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { VEG_TYPES } from '../../src/core/state/vegetationSpecs';
import { outlineFromLonLatRing, OUTLINE_MAX_VERTICES, simplifyRing } from '../../src/io/openData/buildingOutline';
import { type GeoBbox } from '../../src/io/openData/geoBbox';
import { rasterizeOsmBuildings } from '../../src/io/openData/osmBuildingRaster';
import { type LonLatPoint } from '../../src/io/openData/osmParser';
import { deserializeScenario, serializeScenario, validateScenarioFileV1 } from '../../src/io/scenarioCodec';
import { createPresetScenario } from '../../src/presets/presetRegistry';
import { BuildingFootprintLayer } from '../../src/renderer/buildingFootprintLayer';
import { buildBuildingGeometry, chooseRoofKind } from '../../src/renderer/buildingShapeGeometry';
import { SceneManager } from '../../src/renderer/sceneManager';
import { createTerrainGridMetrics } from '../../src/renderer/terrainMath';
import { type BuildingVisualSpec } from '../../src/renderer/v2Placements';
import { SimController } from '../../src/ui/simController';
import { BuildingWireTracker } from '../../src/worker/v2BuildingWire';
import { createInProcessWorkerPair } from './openDataTestHelpers';

/** 10 × 10 grid; one cell = 0.001° (≈ 74 m E-W, 111 m N-S at 48° N — only the grid fraction matters here). */
const BBOX: GeoBbox = { west: 8, east: 8.01, south: 48, north: 48.01 };
const N = 10;
const lon = (x: number): number => BBOX.west + x * 0.001;
const lat = (y: number): number => BBOX.north - y * 0.001;

function ringCells(pts: readonly (readonly [number, number])[]): LonLatPoint[] {
  return pts.map(([x, y]) => [lon(x), lat(y)] as const);
}

describe('Session 28.2 — real building outlines in the scenario file', () => {
  it('simplifies a noisy ring to its corners in grid metres (0.1 m), drops degenerate rings', () => {
    // 2 × 1 cells with redundant points on the edges and a closing duplicate; cell size 10 m
    const ring = ringCells([[1, 1], [2, 1], [3, 1.0001], [3, 2], [2, 2], [1, 2], [1, 1]]);
    const outline = outlineFromLonLatRing(ring, BBOX, N, N, 10)!;
    expect(outline).toHaveLength(4);
    const xs = outline.map((p) => p[0]).sort((a, b) => a - b);
    expect(xs[0]).toBeCloseTo(10, 6);
    expect(xs[3]).toBeCloseTo(30, 6);
    for (const [x, y] of outline) { expect(Math.round(x * 10)).toBeCloseTo(x * 10, 6); expect(Math.round(y * 10)).toBeCloseTo(y * 10, 6); }
    expect(outlineFromLonLatRing(ringCells([[1, 1], [1.01, 1], [1.01, 1.01]]), BBOX, N, N, 10)).toBeNull();
  });

  it('caps the vertex count of a very detailed outline', () => {
    const circle: Array<readonly [number, number]> = [];
    for (let i = 0; i < 400; i++) circle.push([5 + 3 * Math.cos((i / 400) * 2 * Math.PI), 5 + 3 * Math.sin((i / 400) * 2 * Math.PI)]);
    const outline = outlineFromLonLatRing(ringCells(circle), BBOX, N, N, 10)!;
    expect(outline.length).toBeLessThanOrEqual(OUTLINE_MAX_VERTICES);
    expect(outline.length).toBeGreaterThanOrEqual(8);
    expect(simplifyRing([[0, 0], [1, 0], [1, 1]], 5)).toHaveLength(3);
  });

  it('stores outline + height only when the cell size is known (rasterizer stays backward compatible)', () => {
    const cells = N * N;
    const input = {
      osmBuildings: [{ id: 1, occupancy: 'residential' as const, stories: 3, heightM: 9.37, ring: ringCells([[2, 2], [4, 2], [4, 4], [2, 4]]) }],
      bbox: BBOX, nx: N, ny: N, elevation: new Float32Array(cells).fill(100), burnDepth: new Float32Array(cells),
      landuse: new Uint8Array(cells).fill(VEG_TYPES.GRASS), vegAge: new Float32Array(cells), existing: [],
    };
    const legacy = rasterizeOsmBuildings({ ...input, landuse: new Uint8Array(cells) }).buildings[0]!;
    expect(legacy.outlineM).toBeUndefined();
    expect(legacy.heightM).toBeUndefined();
    const b = rasterizeOsmBuildings({ ...input, cellSizeM: 8 }).buildings[0]!;
    expect(b.heightM).toBe(9.4);
    expect(b.outlineM).toHaveLength(4);
    expect(b.footprintCells).toEqual(legacy.footprintCells); // physics unchanged
  });

  it('validates the optional fields; old files load unchanged and new ones round-trip', () => {
    const base = createPresetScenario('floodplain-town', { nx: 64, ny: 64, dx: 4 });
    expect(base.v2Data!.buildings.length).toBeGreaterThan(0);
    expect(base.v2Data!.buildings.every((b) => b.outlineM === undefined)).toBe(true);
    expect(() => validateScenarioFileV1(JSON.parse(serializeScenario(base)))).not.toThrow();

    const [first, ...rest] = base.v2Data!.buildings;
    const withShape = { ...first!, outlineM: [[10, 10], [22.5, 10], [22.5, 18], [10, 18]] as Array<readonly [number, number]>, heightM: 11.5 };
    const next = { ...base, v2Data: { ...base.v2Data!, buildings: [withShape, ...rest] } };
    const back = deserializeScenario(serializeScenario(next));
    expect(back.v2Data!.buildings[0]!.outlineM).toEqual(withShape.outlineM);
    expect(back.v2Data!.buildings[0]!.heightM).toBe(11.5);

    const bad = (patch: Record<string, unknown>) => {
      const raw = JSON.parse(serializeScenario(next)) as { v2Data: { buildings: Record<string, unknown>[] } };
      Object.assign(raw.v2Data.buildings[0]!, patch);
      return () => validateScenarioFileV1(raw);
    };
    expect(bad({ outlineM: [[0, 0], [1, 1]] })).toThrow(/outlineM/);
    expect(bad({ outlineM: [[0, 0], [1, 'x'], [2, 2]] })).toThrow(/outlineM/);
    expect(bad({ outlineM: [[0, 0], [1e7, 0], [2, 2]] })).toThrow(/outlineM/);
    expect(bad({ heightM: -1 })).toThrow(/heightM/);
    expect(bad({ heightM: Number.NaN })).toThrow(/heightM/);
  });
});

describe('Session 28.2 — outline on the Worker wire', () => {
  it('sends outline + height with the full list only, never in live updates', () => {
    const tracker = new BuildingWireTracker();
    tracker.setVisuals([{ id: 7, outlineM: [[0, 0], [5, 0], [5, 5]], heightM: 6 }, { id: 8 }]);
    const state = (id: number, cellar: number) => ({
      id, occupancy: 'residential', stories: 2, floorElevationM: 0, footprintIndices: Uint32Array.of(id),
      structuralState: 'intact', cellarVolumeM3: cellar, cellarCapacityM3: 10, maxFloodLoad: 0,
    }) as unknown as Parameters<BuildingWireTracker['encode']>[0][number];
    const full = tracker.encode([state(7, 0), state(8, 0)], 16).full!;
    expect(full[0]!.outlineM).toEqual([[0, 0], [5, 0], [5, 5]]);
    expect(full[0]!.heightM).toBe(6);
    expect(full[1]!.outlineM).toBeUndefined();
    const delta = tracker.encode([state(7, 1), state(8, 0)], 16);
    expect(delta.updates).toHaveLength(1);
    expect('outlineM' in delta.updates![0]!).toBe(false);
  });
});

function spec(id: number, patch: Partial<BuildingVisualSpec> = {}): BuildingVisualSpec {
  return {
    id, footprintCells: [[4, 4], [5, 4]], floorElevationM: 10, stories: 2, occupancy: 'residential', structuralState: 'intact', ...patch,
  };
}

describe('Session 28.2 — extruded footprints in 3D', () => {
  const metrics = createTerrainGridMetrics(16, 16, 10);
  const elevation = new Float32Array(16 * 16).fill(10);

  it('extrudes the real outline: walls face outward, small houses get a hipped roof, large halls a flat one', () => {
    const house = buildBuildingGeometry(spec(1, { outlineM: [[40, 40], [52, 40], [52, 48], [40, 48]], heightM: 9 }), elevation, metrics)!;
    expect(house.roof).toBe('hipped');
    const hall = buildBuildingGeometry(spec(2, { outlineM: [[20, 20], [60, 20], [60, 50], [20, 50]], heightM: 12 }), elevation, metrics)!;
    expect(hall.roof).toBe('flat');
    const ell = buildBuildingGeometry(spec(3, { outlineM: [[0, 0], [16, 0], [16, 4], [4, 4], [4, 16], [0, 16]] }), elevation, metrics)!;
    expect(ell.roof).toBe('flat'); // small but not rectangular
    expect(chooseRoofKind(100, 110, 'damaged')).toBe('flat');

    let maxY = -Infinity; let minY = Infinity;
    for (let i = 1; i < hall.positions.length; i += 3) { maxY = Math.max(maxY, hall.positions[i]!); minY = Math.min(minY, hall.positions[i]!); }
    expect(maxY).toBeCloseTo(22, 4); // ground 10 m + real height 12 m
    expect(minY).toBeLessThan(10); // seated below the ground
    // Outline x 20..60 m → world x -60..-20 (map is 160 m wide, centred)
    let minX = Infinity; let maxX = -Infinity;
    for (let i = 0; i < hall.positions.length; i += 3) { minX = Math.min(minX, hall.positions[i]!); maxX = Math.max(maxX, hall.positions[i]!); }
    expect(minX).toBeCloseTo(-60, 4);
    expect(maxX).toBeCloseTo(-20, 4);
    // Every wall normal points away from the footprint centre (-40, -45)
    for (let t = 0; t < hall.normals.length; t += 9) {
      const ny = hall.normals[t + 1]!;
      if (Math.abs(ny) > 0.5) { expect(ny).toBeGreaterThan(0); continue; } // flat roof faces up
      const px = (hall.positions[t]! + hall.positions[t + 3]! + hall.positions[t + 6]!) / 3 + 40;
      const pz = (hall.positions[t + 2]! + hall.positions[t + 5]! + hall.positions[t + 8]!) / 3 + 35;
      expect(px * hall.normals[t]! + pz * hall.normals[t + 2]!).toBeGreaterThan(0);
    }
  });

  it('keeps the hipped roof inside the footprint (+ overhang) whichever edge is the long side', () => {
    // First edge short (8 m along x), long side 12 m along y, rotated 30°
    const a = Math.PI / 6;
    const rot = (x: number, y: number): readonly [number, number] => [80 + x * Math.cos(a) - y * Math.sin(a), 80 + x * Math.sin(a) + y * Math.cos(a)];
    const outlineM = [rot(-4, -6), rot(4, -6), rot(4, 6), rot(-4, 6)];
    const g = buildBuildingGeometry(spec(5, { outlineM, heightM: 8 }), elevation, metrics)!;
    expect(g.roof).toBe('hipped');
    for (let i = 0; i < g.positions.length; i += 3) {
      const wx = g.positions[i]! + 80; const wz = g.positions[i + 2]! + 80; // world → outline metres
      const dx = wx - 80; const dz = wz - 80;
      const lx = dx * Math.cos(a) + dz * Math.sin(a); const ly = -dx * Math.sin(a) + dz * Math.cos(a);
      expect(Math.abs(lx)).toBeLessThanOrEqual(4 + 0.36);
      expect(Math.abs(ly)).toBeLessThanOrEqual(6 + 0.36);
    }
  });

  it('falls back to the cell footprint for buildings without an outline (presets, hand-placed)', () => {
    const g = buildBuildingGeometry(spec(4), elevation, metrics)!;
    let minX = Infinity; let maxX = -Infinity;
    for (let i = 0; i < g.positions.length; i += 3) { minX = Math.min(minX, g.positions[i]!); maxX = Math.max(maxX, g.positions[i]!); }
    expect(maxX - minX).toBeGreaterThan(15); // 2 cells × 10 m × 0.9 inset (+ roof overhang)
    expect(maxX - minX).toBeLessThan(20.8);
  });

  it('merges one mesh per state and rebuilds nothing when only cellar volumes change', () => {
    const group = new THREE.Group();
    const layer = new BuildingFootprintLayer(group);
    const list = Array.from({ length: 50 }, (_, i) => spec(i + 1, { footprintCells: [[i % 16, Math.floor(i / 16)]] }));
    const first = layer.update(elevation, metrics, list, null);
    expect(first).toMatchObject({ intact: 50, damaged: 0, collapsed: 0, rebuilt: 50 });
    const intactMesh = layer.getMesh('intact')!;
    expect(group.children).toContain(intactMesh);

    const again = layer.update(elevation, metrics, list.map((b) => ({ ...b })), null);
    expect(again.rebuilt).toBe(0);
    expect(layer.getMesh('intact')).toBe(intactMesh); // same geometry, no re-merge

    const changed = list.map((b) => (b.id === 3 ? { ...b, structuralState: 'damaged' as const } : b));
    const next = layer.update(elevation, metrics, changed, 3);
    expect(next).toMatchObject({ intact: 49, damaged: 1, rebuilt: 1 });
    expect(layer.getMesh('intact')).not.toBe(intactMesh);
    expect(layer.getHighlightMesh()).not.toBeNull();
    layer.update(elevation, metrics, changed, null);
    expect(layer.getHighlightMesh()).toBeNull();
    layer.dispose();
    expect(group.children).toHaveLength(0);
  });

  it('end to end: an imported file with outlines reaches the 3D layer through the Worker', () => {
    const base = createPresetScenario('floodplain-town', { nx: 64, ny: 64, dx: 4 });
    const buildings = base.v2Data!.buildings.map((b) => {
      const [x, y] = b.footprintCells[0]!;
      return { ...b, outlineM: [[x * 4 + 0.5, y * 4 + 0.5], [x * 4 + 3.5, y * 4 + 0.5], [x * 4 + 3.5, y * 4 + 3.2], [x * 4 + 0.5, y * 4 + 3.2]] as Array<readonly [number, number]>, heightM: 7 };
    });
    const scenario = { ...base, v2Data: { ...base.v2Data!, buildings } };
    const { client } = createInProcessWorkerPair();
    const scene = new SceneManager({ initialQuality: 'pi5', autoStartLoop: false });
    const ctrl = new SimController({ workerClient: client, renderer: scene, initialQuality: 'pi5' });
    ctrl.importScenarioJson(serializeScenario(scenario));
    const v2 = ctrl.getState().v2!;
    expect(v2.buildings).toHaveLength(buildings.length);
    expect(v2.buildings.every((b) => b.outlineM?.length === 4 && b.heightM === 7)).toBe(true);
    expect(scene.instancedLayers.getStats().buildingIntactCount).toBe(buildings.length);
    ctrl.dispose();
    scene.dispose();
  });
});
