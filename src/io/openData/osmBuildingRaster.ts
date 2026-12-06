import { VEG_TYPES } from '../../core/state/vegetationSpecs';
import { type BuildingRecordV1 } from '../scenarioTypes';
import { outlineFromLonLatRing, roundBuildingHeightM } from './buildingOutline';
import { type GeoBbox } from './geoBbox';
import { projectLonLatToGrid, rasterizePolygonCells } from './osmGeometry';
import { type OsmBuildingFeature } from './osmParser';

/**
 * OSM building footprints → non-overlapping `v2Data.buildings` on the simulation grid.
 * Rules (honest at any cell size): largest buildings first, so a cap or an overlap never drops a big house
 * in favour of a shed; a cell belongs to a building when its centre is inside the footprint; a building
 * smaller than a cell gets its centroid cell only if it covers at least `MIN_CELL_COVER` of a cell —
 * smaller ones (garden sheds, garages) are left out instead of blocking a whole cell of flow.
 */

export const DEFAULT_MAX_BUILDINGS = 6000;
export const HARD_MAX_BUILDINGS = 20000;
/** Minimum footprint area, as a fraction of one cell, for a sub-cell building to occupy its centroid cell. */
export const MIN_CELL_COVER = 0.4;

export interface BuildingRasterStats {
  readonly buildingsAdded: number;
  /** Smaller than `MIN_CELL_COVER` of a cell at this grid size. */
  readonly buildingsTooSmall: number;
  /** Every cell already taken by a larger building or a burned river channel. */
  readonly buildingsOverlapping: number;
  /** Dropped by the building cap (always the smallest ones). */
  readonly buildingsOverCap: number;
}

export interface BuildingRasterInput {
  readonly osmBuildings: readonly OsmBuildingFeature[];
  readonly bbox: GeoBbox;
  readonly nx: number;
  readonly ny: number;
  readonly elevation: Float32Array;
  readonly burnDepth: Float32Array;
  readonly landuse: Uint8Array;
  readonly vegAge: Float32Array;
  readonly existing: readonly BuildingRecordV1[];
  readonly maxBuildings?: number;
  /** Cell size [m]; when given, each building also stores its simplified real outline + height (Session 28.2). */
  readonly cellSizeM?: number;
}

/** Footprint area in grid-cell units (1 = one full cell). */
export function footprintAreaCells(ring: OsmBuildingFeature['ring'], bbox: GeoBbox, nx: number, ny: number): number {
  let a = 0;
  let prev = projectLonLatToGrid(ring[ring.length - 1]!, bbox, nx, ny);
  for (const pt of ring) {
    const cur = projectLonLatToGrid(pt, bbox, nx, ny);
    a += prev[0] * cur[1] - cur[0] * prev[1];
    prev = cur;
  }
  return Math.abs(a) / 2;
}

/** Footprint area [m²] on a local equirectangular projection (accurate to well under 1 % for buildings). */
export function footprintAreaM2(ring: OsmBuildingFeature['ring']): number {
  if (ring.length < 3) return 0;
  const lat0 = (ring[0]![1] * Math.PI) / 180;
  const mLat = 111_320;
  const mLon = 111_320 * Math.cos(lat0);
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    a += ring[j]![0] * mLon * (ring[i]![1] * mLat) - ring[i]![0] * mLon * (ring[j]![1] * mLat);
  }
  return Math.abs(a) / 2;
}

/** Preview for the import dialog: how many buildings are large enough to occupy a cell of `cellSizeM`. */
export function estimateBuildingKeep(
  buildings: readonly OsmBuildingFeature[],
  cellSizeM: number,
): { readonly kept: number; readonly small: number; readonly minAreaM2: number } {
  const minAreaM2 = MIN_CELL_COVER * cellSizeM * cellSizeM;
  let small = 0;
  for (const b of buildings) if (footprintAreaM2(b.ring) < minAreaM2) small++;
  return { kept: buildings.length - small, small, minAreaM2 };
}

export function rasterizeOsmBuildings(input: BuildingRasterInput): { buildings: BuildingRecordV1[]; stats: BuildingRasterStats } {
  const { bbox, nx, ny, elevation, burnDepth, landuse, vegAge } = input;
  const maxBuildings = Math.max(0, Math.min(HARD_MAX_BUILDINGS, Math.round(input.maxBuildings ?? DEFAULT_MAX_BUILDINGS)));
  const claimed = new Set<number>();
  const buildings: BuildingRecordV1[] = [...input.existing];
  let nextId = buildings.reduce((m, b) => Math.max(m, b.id), 0) + 1;
  for (const b of buildings) for (const [x, y] of b.footprintCells) claimed.add(y * nx + x);

  const ranked = input.osmBuildings
    .map((b, order) => ({ b, order, area: footprintAreaCells(b.ring, bbox, nx, ny) }))
    .sort((p, q) => q.area - p.area || p.order - q.order);

  let added = 0;
  let tooSmall = 0;
  let overlapping = 0;
  let overCap = 0;
  for (const { b, area } of ranked) {
    let cells = rasterizePolygonCells(b.ring, bbox, nx, ny, false);
    if (cells.length === 0) {
      if (area < MIN_CELL_COVER) { tooSmall++; continue; }
      cells = rasterizePolygonCells(b.ring, bbox, nx, ny, true);
    }
    const valid: Array<readonly [number, number]> = [];
    let zSum = 0;
    for (const [x, y] of cells) {
      const idx = y * nx + x;
      if (claimed.has(idx) || burnDepth[idx]! > 0) continue;
      valid.push([x, y]);
      zSum += elevation[idx]!;
    }
    if (valid.length === 0) { overlapping++; continue; }
    if (added >= maxBuildings) { overCap++; continue; }
    for (const [x, y] of valid) {
      const idx = y * nx + x;
      claimed.add(idx);
      landuse[idx] = VEG_TYPES.URBAN;
      vegAge[idx] = 0;
    }
    const outlineM = input.cellSizeM ? outlineFromLonLatRing(b.ring, bbox, nx, ny, input.cellSizeM) : null;
    const heightM = input.cellSizeM ? roundBuildingHeightM(b.heightM) : undefined;
    buildings.push({
      id: nextId++,
      footprintCells: valid,
      floorElevationM: Math.round((zSum / valid.length) * 100) / 100,
      stories: b.stories,
      occupancy: b.occupancy,
      ...(outlineM ? { outlineM } : {}),
      ...(heightM !== undefined ? { heightM } : {}),
    });
    added++;
  }
  return {
    buildings,
    stats: { buildingsAdded: added, buildingsTooSmall: tooSmall, buildingsOverlapping: overlapping, buildingsOverCap: overCap },
  };
}
