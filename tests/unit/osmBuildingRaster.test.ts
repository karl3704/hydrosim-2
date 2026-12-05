import { describe, expect, it } from 'vitest';
import { VEG_TYPES } from '../../src/core/state/vegetationSpecs';
import { type GeoBbox } from '../../src/io/openData/geoBbox';
import {
  estimateBuildingKeep,
  footprintAreaM2,
  MIN_CELL_COVER,
  rasterizeOsmBuildings,
} from '../../src/io/openData/osmBuildingRaster';
import { rasterizePolygonWithHoles } from '../../src/io/openData/osmGeometry';
import { type LonLatPoint, type OsmBuildingFeature } from '../../src/io/openData/osmParser';

/** 10 × 10 grid; one cell = 0.001° in both axes (cells are not square in metres, which these rules do not need). */
const BBOX: GeoBbox = { west: 8, east: 8.01, south: 48, north: 48.01 };
const N = 10;

/** Axis-aligned footprint in cell units (x right, y down from the north edge). */
function box(x0: number, y0: number, x1: number, y1: number): LonLatPoint[] {
  const lon = (x: number): number => BBOX.west + x * 0.001;
  const lat = (y: number): number => BBOX.north - y * 0.001;
  return [[lon(x0), lat(y0)], [lon(x1), lat(y0)], [lon(x1), lat(y1)], [lon(x0), lat(y1)]];
}

function building(id: number, ring: LonLatPoint[]): OsmBuildingFeature {
  return { id, occupancy: 'residential', stories: 2, ring };
}

function run(osmBuildings: OsmBuildingFeature[], maxBuildings?: number, burnCells: number[] = []) {
  const cells = N * N;
  const burnDepth = new Float32Array(cells);
  for (const c of burnCells) burnDepth[c] = 1;
  return rasterizeOsmBuildings({
    osmBuildings, bbox: BBOX, nx: N, ny: N, elevation: new Float32Array(cells).fill(100), burnDepth,
    landuse: new Uint8Array(cells).fill(VEG_TYPES.GRASS), vegAge: new Float32Array(cells), existing: [], maxBuildings,
  });
}

describe('OSM building rasterization rules', () => {
  it('lets the larger building win a contested cell, whatever the OSM order', () => {
    const shed = building(1, box(2.2, 2.2, 2.8, 2.8)); // covers the centre of cell (2,2) only, 0.36 cells
    const hall = building(2, box(1, 1, 4, 4)); // 9 cells incl. (2,2)
    const { buildings, stats } = run([shed, hall]);
    expect(buildings).toHaveLength(1);
    expect(buildings[0]!.footprintCells).toHaveLength(9);
    expect(stats).toMatchObject({ buildingsAdded: 1, buildingsOverlapping: 1, buildingsTooSmall: 0 });
  });

  it('gives a sub-cell house its centroid cell but leaves out sheds below the cover threshold', () => {
    const house = building(1, box(5.0, 5.0, 5.45, 5.45)); // misses the cell centre, 0.2 cells → too small
    const villa = building(2, box(7.0, 7.0, 7.49, 7.95)); // misses the centre (7.5, 7.5), 0.47 cells → kept
    const { buildings, stats } = run([house, villa]);
    expect(MIN_CELL_COVER).toBeCloseTo(0.4, 6);
    expect(stats).toMatchObject({ buildingsAdded: 1, buildingsTooSmall: 1 });
    expect(buildings[0]!.footprintCells).toEqual([[7, 7]]);
  });

  it('drops the smallest buildings first when the cap is reached and never builds on river cells', () => {
    const big = building(1, box(0, 0, 3, 3));
    const mid = building(2, box(5, 0, 7, 2));
    const small = building(3, box(8, 8, 9, 9));
    const { buildings, stats } = run([small, mid, big], 2);
    expect(buildings.map((b) => b.footprintCells.length)).toEqual([9, 4]);
    expect(stats.buildingsOverCap).toBe(1);
    const onRiver = run([building(4, box(4, 4, 5, 5))], undefined, [4 * N + 4]);
    expect(onRiver.stats.buildingsOverlapping).toBe(1);
  });

  it('marks building cells as urban land', () => {
    const cells = N * N;
    const landuse = new Uint8Array(cells).fill(VEG_TYPES.GRASS);
    rasterizeOsmBuildings({
      osmBuildings: [building(1, box(1, 1, 3, 3))], bbox: BBOX, nx: N, ny: N, elevation: new Float32Array(cells),
      burnDepth: new Float32Array(cells), landuse, vegAge: new Float32Array(cells), existing: [],
    });
    expect(landuse[1 * N + 1]).toBe(VEG_TYPES.URBAN);
    expect(landuse[0]).toBe(VEG_TYPES.GRASS);
  });

  it('estimates the dialog preview from real footprint areas', () => {
    // 20 m × 20 m and 5 m × 5 m footprints near 48° N.
    const mLat = 1 / 111_320;
    const mLon = 1 / (111_320 * Math.cos((48 * Math.PI) / 180));
    const sq = (side: number): LonLatPoint[] => [[8, 48], [8 + side * mLon, 48], [8 + side * mLon, 48 + side * mLat], [8, 48 + side * mLat]];
    expect(footprintAreaM2(sq(20))).toBeCloseTo(400, -1);
    const est = estimateBuildingKeep([building(1, sq(20)), building(2, sq(5))], 10);
    expect(est).toEqual({ kept: 1, small: 1, minAreaM2: 40 });
  });

  it('keeps clearings inside land-cover polygons free', () => {
    const cells = rasterizePolygonWithHoles(box(0, 0, 10, 10), [box(2, 2, 5, 5)], BBOX, N, N);
    expect(cells).toHaveLength(100 - 9);
    expect(cells.some(([x, y]) => x === 3 && y === 3)).toBe(false);
  });
});
