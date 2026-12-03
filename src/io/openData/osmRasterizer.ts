import { SOIL_MATERIAL_IDS, type SoilLayerTemplate } from '../../core/state/soilProfiles';
import { VEG_TYPES } from '../../core/state/vegetationSpecs';
import {
  decodeFloat32Base64,
  decodeFloat32Rle,
  decodeUint8Rle,
  encodeFloat32Base64,
  encodeFloat32Rle,
  encodeUint8Rle,
} from '../rasterEncoding';
import { validateScenarioFileV1 } from '../scenarioCodec';
import {
  type BuildingRecordV1,
  type DefenceRecordV1,
  type ScenarioFileV1,
} from '../scenarioTypes';
import { type GeoBbox } from './geoBbox';
import { type OsmFeatureCollection, type OsmWaterwayKind } from './osmParser';
import {
  buildDefenceFacesFromPolyline,
  computeEffectiveBbox,
  rasterizePolygonCells,
  rasterizePolylineCells,
} from './osmGeometry';

export { computeEffectiveBbox };

export interface OsmApplyOptions {
  readonly streamBurnScale?: number;
  readonly maxBuildings?: number;
  readonly maxDefences?: number;
}

export interface OsmAppliedStats {
  readonly burnedChannelCells: number;
  readonly landuseCellsUpdated: number;
  readonly buildingsAdded: number;
  readonly defencesAdded: number;
}

export interface OsmApplyResult {
  readonly scenario: ScenarioFileV1;
  readonly stats: OsmAppliedStats;
}

const STREAM_BURN_DEPTH_M: Readonly<Record<OsmWaterwayKind, number>> = {
  river: 1.5,
  canal: 1.2,
  stream: 0.8,
  drain: 0.5,
  ditch: 0.45,
};

const DEFAULT_WATERWAY_WIDTH_M: Readonly<Record<OsmWaterwayKind, number>> = {
  river: 18,
  canal: 14,
  stream: 6,
  drain: 4,
  ditch: 3,
};

function buildUrbanSealedSoilProfile(base: readonly SoilLayerTemplate[]): SoilLayerTemplate[] {
  return base.map((layer, idx) =>
    idx === 0
      ? { ...layer, materialId: SOIL_MATERIAL_IDS.URBAN_SEALED, initialSaturation: 0.1 }
      : { ...layer },
  );
}

/**
 * Applies OSM waterways (DEM stream-burning), landuse/roughness (with urban topsoil sealing),
 * building footprints (v2Data.buildings), and levees/floodwalls (v2Data.defences) onto a ScenarioFileV1.
 */
export function applyOsmFeaturesToScenario(
  scenario: ScenarioFileV1,
  bbox: GeoBbox,
  osm: OsmFeatureCollection,
  options: OsmApplyOptions = {},
): OsmApplyResult {
  const { nx, ny, dx } = scenario.grid;
  const cellCount = nx * ny;
  const elevation = new Float32Array(decodeFloat32Base64(scenario.rasters.elevationB64, cellCount, 'elevationB64'));
  const landuse = scenario.rasters.landuseRle
    ? new Uint8Array(decodeUint8Rle(scenario.rasters.landuseRle, cellCount, 'landuseRle'))
    : new Uint8Array(cellCount).fill(VEG_TYPES.GRASS);
  const vegAge = scenario.rasters.vegAgeRle
    ? new Float32Array(decodeFloat32Rle(scenario.rasters.vegAgeRle, cellCount, 'vegAgeRle', 0))
    : new Float32Array(cellCount).fill(3);

  // 1. Landuse polygons sorted by priority (broad meadow/forest first, urban/wetland on top).
  const sortedLu = [...osm.landuse].sort((a, b) => a.priority - b.priority);
  const luTouched = new Uint8Array(cellCount);
  let landuseCellsUpdated = 0;
  for (const poly of sortedLu) {
    const cells = rasterizePolygonCells(poly.ring, bbox, nx, ny, false);
    for (const [x, y] of cells) {
      const idx = y * nx + x;
      landuse[idx] = poly.vegType;
      vegAge[idx] = poly.vegAgeYears;
      if (luTouched[idx] === 0) {
        luTouched[idx] = 1;
        landuseCellsUpdated++;
      }
    }
  }

  // 2. Waterway stream-burning into DEM (idempotent max burn depth per cell, clearing channel roughness).
  const burnScale = Math.max(0.25, Math.min(3, options.streamBurnScale ?? 1));
  const burnDepth = new Float32Array(cellCount);
  for (const ww of osm.waterways) {
    const depth = STREAM_BURN_DEPTH_M[ww.kind] * burnScale;
    const widthM = ww.widthM ?? DEFAULT_WATERWAY_WIDTH_M[ww.kind];
    const halfCells = Math.min(4, Math.floor((0.5 * widthM) / dx));
    const coreCells = rasterizePolylineCells(ww.points, bbox, nx, ny);
    for (const [cx, cy] of coreCells) {
      for (let oy = -halfCells; oy <= halfCells; oy++) {
        const y = cy + oy;
        if (y < 0 || y >= ny) continue;
        for (let ox = -halfCells; ox <= halfCells; ox++) {
          const x = cx + ox;
          if (x < 0 || x >= nx) continue;
          const dist = Math.hypot(ox, oy);
          if (dist > halfCells + 0.35) continue;
          const factor = halfCells > 0 ? Math.max(0.4, 1 - (dist / (halfCells + 0.5)) * 0.6) : 1;
          const d = depth * factor;
          const idx = y * nx + x;
          if (d > burnDepth[idx]!) burnDepth[idx] = d;
        }
      }
    }
  }
  let burnedChannelCells = 0;
  for (let i = 0; i < cellCount; i++) {
    if (burnDepth[i]! > 0) {
      elevation[i] = Math.fround(elevation[i]! - burnDepth[i]!);
      landuse[i] = VEG_TYPES.BARE;
      vegAge[i] = 0;
      burnedChannelCells++;
    }
  }

  // 3. Building footprints -> non-overlapping v2Data.buildings (skipping burned river cells).
  const maxBuildings = Math.max(0, Math.min(1000, Math.round(options.maxBuildings ?? 400)));
  const claimedCells = new Set<number>();
  const buildings: BuildingRecordV1[] = [...(scenario.v2Data?.buildings ?? [])];
  let nextBuildingId = buildings.reduce((m, b) => Math.max(m, b.id), 0) + 1;
  for (const b of buildings) {
    for (const [x, y] of b.footprintCells) claimedCells.add(y * nx + x);
  }
  let buildingsAdded = 0;
  for (const b of osm.buildings) {
    if (buildingsAdded >= maxBuildings) break;
    const rawCells = rasterizePolygonCells(b.ring, bbox, nx, ny, true);
    const validCells: Array<readonly [number, number]> = [];
    let zSum = 0;
    for (const [x, y] of rawCells) {
      const idx = y * nx + x;
      if (claimedCells.has(idx) || burnDepth[idx]! > 0) continue;
      validCells.push([x, y]);
      zSum += elevation[idx]!;
    }
    if (validCells.length === 0) continue;
    for (const [x, y] of validCells) {
      const idx = y * nx + x;
      claimedCells.add(idx);
      landuse[idx] = VEG_TYPES.URBAN;
      vegAge[idx] = 0;
    }
    buildings.push({
      id: nextBuildingId++,
      footprintCells: validCells,
      floorElevationM: Math.round((zSum / validCells.length) * 100) / 100,
      stories: b.stories,
      occupancy: b.occupancy,
    });
    buildingsAdded++;
  }

  // 4. Flood defences (levees & floodwalls) -> v2Data.defences with cell-face crests.
  const maxDefences = Math.max(0, Math.min(200, Math.round(options.maxDefences ?? 64)));
  const defences: DefenceRecordV1[] = [...(scenario.v2Data?.defences ?? [])];
  let defencesAdded = 0;
  for (const def of osm.defences) {
    if (defencesAdded >= maxDefences) break;
    const faces = buildDefenceFacesFromPolyline(def.points, bbox, elevation, nx, ny, def.heightM);
    if (faces.length === 0) continue;
    defences.push({
      id: `osm-${def.kind}-${def.id}`,
      kind: def.kind,
      heightAboveBedM: Math.round(def.heightM * 100) / 100,
      faces,
    });
    defencesAdded++;
  }

  // 5. Urban topsoil sealing (layer 0 -> URBAN_SEALED) via soilProfiles when URBAN cells exist.
  let hasUrban = false;
  const soilProfileIndex = new Uint8Array(cellCount);
  const existingProfiles = scenario.soilProfiles ? [...scenario.soilProfiles] : [];
  const urbanProfileIndex = existingProfiles.length + 1;
  for (let i = 0; i < cellCount; i++) {
    if (landuse[i] === VEG_TYPES.URBAN) {
      soilProfileIndex[i] = urbanProfileIndex;
      hasUrban = true;
    }
  }
  const soilProfiles = hasUrban
    ? [...existingProfiles, buildUrbanSealedSoilProfile(scenario.soilTemplates)]
    : scenario.soilProfiles;

  const enriched: ScenarioFileV1 = {
    ...scenario,
    ...(soilProfiles && soilProfiles.length > 0 ? { soilProfiles } : {}),
    rasters: {
      ...scenario.rasters,
      elevationB64: encodeFloat32Base64(elevation),
      landuseRle: encodeUint8Rle(landuse),
      vegTypeRle: encodeUint8Rle(landuse),
      vegAgeRle: encodeFloat32Rle(vegAge),
      ...(hasUrban ? { soilProfileIndexRle: encodeUint8Rle(soilProfileIndex) } : {}),
    },
    v2Data: { ...(scenario.v2Data ?? {}), buildings, defences },
  };
  validateScenarioFileV1(enriched);
  return { scenario: enriched, stats: { burnedChannelCells, landuseCellsUpdated, buildingsAdded, defencesAdded } };
}
