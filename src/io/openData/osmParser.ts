import { type BuildingOccupancy } from '../../core/v2/buildingValidation';
import { VEG_TYPES, type VegTypeId } from '../../core/state/vegetationSpecs';
import { OpenDataDemError, type GeoBbox } from './geoBbox';

export type OsmWaterwayKind = 'river' | 'stream' | 'canal' | 'drain' | 'ditch';
export type OsmDefenceKind = 'levee' | 'floodwall';
export type LonLatPoint = readonly [number, number];

export interface OsmWaterwayFeature {
  readonly id: number;
  readonly kind: OsmWaterwayKind;
  readonly widthM?: number;
  readonly name?: string;
  readonly points: readonly LonLatPoint[];
}

export interface OsmBuildingFeature {
  readonly id: number;
  readonly occupancy: BuildingOccupancy;
  readonly stories: number;
  /** Mapped or derived building height [m] when the source has one. */
  readonly heightM?: number;
  readonly ring: readonly LonLatPoint[];
}

export interface OsmLanduseFeature {
  readonly id: number;
  readonly vegType: VegTypeId;
  readonly vegAgeYears: number;
  readonly priority: number;
  readonly ring: readonly LonLatPoint[];
  /** Inner rings (clearings, courtyards) that keep their own land cover. */
  readonly holes?: ReadonlyArray<readonly LonLatPoint[]>;
}

export interface OsmDefenceFeature {
  readonly id: number;
  readonly kind: OsmDefenceKind;
  readonly heightM: number;
  readonly points: readonly LonLatPoint[];
}

export interface OsmFeatureCounts {
  readonly waterways: number;
  readonly buildings: number;
  readonly landuse: number;
  readonly defences: number;
}

export interface OsmFeatureCollection {
  readonly bbox: GeoBbox;
  readonly waterways: readonly OsmWaterwayFeature[];
  readonly buildings: readonly OsmBuildingFeature[];
  readonly landuse: readonly OsmLanduseFeature[];
  readonly defences: readonly OsmDefenceFeature[];
  readonly counts: OsmFeatureCounts;
  readonly mirrorUsed: string;
  readonly attempts: number;
  /** Where buildings/waterways/land use came from (default: Overpass). */
  readonly source?: 'vector-tiles' | 'overpass';
  /** True when levees/floodwalls could not be loaded (the rest of the data is complete). */
  readonly defencesUnavailable?: boolean;
  /** True on the early tile result while the levee query is still running. */
  readonly defencesPending?: boolean;
}

const VALID_WATERWAYS = new Set<string>(['river', 'stream', 'canal', 'drain', 'ditch']);

interface RawOverpassElement {
  readonly type?: string;
  readonly id?: number;
  readonly lat?: number;
  readonly lon?: number;
  readonly nodes?: readonly number[];
  readonly geometry?: ReadonlyArray<{ readonly lat: number; readonly lon: number }>;
  readonly tags?: Readonly<Record<string, string>>;
}

/** Builds a compact Overpass QL query for waterways, buildings, landuse, and flood defences. */
export function buildOverpassQuery(bbox: GeoBbox, timeoutSec = 25): string {
  const bb = `${bbox.south.toFixed(6)},${bbox.west.toFixed(6)},${bbox.north.toFixed(6)},${bbox.east.toFixed(6)}`;
  const t = Math.max(5, Math.min(60, Math.round(timeoutSec)));
  return [
    `[out:json][timeout:${t}];`,
    '(',
    `  way["waterway"~"^(river|stream|canal|drain|ditch)$"](${bb});`,
    `  way["building"](${bb});`,
    `  way["landuse"](${bb});`,
    `  way["natural"~"^(wood|scrub|heath|grassland|wetland|bare_rock|scree)$"](${bb});`,
    `  way["man_made"~"^(dyke|embankment)$"](${bb});`,
    `  way["barrier"="retaining_wall"](${bb});`,
    `  way["flood_wall"](${bb});`,
    ');',
    'out body geom;',
  ].join('\n');
}

function parsePositiveMeters(raw: string | undefined, min: number, max: number): number | undefined {
  if (!raw) return undefined;
  const match = raw.trim().match(/^(\d+(?:\.\d+)?)/);
  if (!match) return undefined;
  const val = Number(match[1]);
  return Number.isFinite(val) && val >= min && val <= max ? val : undefined;
}

function classifyBuilding(tags: Readonly<Record<string, string>>): { occupancy: BuildingOccupancy; stories: number } {
  const b = (tags.building ?? '').toLowerCase();
  const amenity = (tags.amenity ?? '').toLowerCase();
  let occupancy: BuildingOccupancy = 'residential';
  if (b === 'industrial' || b === 'warehouse' || b === 'manufacture' || b === 'factory' || tags.industrial !== undefined) {
    occupancy = 'industrial';
  } else if (
    b === 'hospital' || b === 'school' || b === 'university' || b === 'public' || b === 'civic' ||
    b === 'fire_station' || b === 'train_station' || amenity === 'hospital' || amenity === 'school' ||
    amenity === 'fire_station' || amenity === 'police'
  ) {
    occupancy = 'infrastructure';
  } else if (
    b === 'commercial' || b === 'retail' || b === 'office' || b === 'supermarket' ||
    b === 'hotel' || tags.shop !== undefined || tags.office !== undefined
  ) {
    occupancy = 'commercial';
  }
  const levelsRaw = Number(tags['building:levels']);
  const defaultStories = occupancy === 'industrial' ? 1 : occupancy === 'commercial' ? 3 : 2;
  const stories = Number.isFinite(levelsRaw) && levelsRaw >= 1 ? Math.min(20, Math.round(levelsRaw)) : defaultStories;
  return { occupancy, stories };
}

export function classifyLanduse(
  tags: Readonly<Record<string, string>>,
): { vegType: VegTypeId; vegAgeYears: number; priority: number } | null {
  const lu = (tags.landuse ?? '').toLowerCase();
  const nat = (tags.natural ?? '').toLowerCase();
  const leaf = (tags.leaf_type ?? '').toLowerCase();
  if (lu === 'forest' || nat === 'wood') {
    const isConifer = leaf === 'needleleaved' || leaf === 'needleleaf';
    return { vegType: isConifer ? VEG_TYPES.CONIFEROUS_FOREST : VEG_TYPES.DECIDUOUS_FOREST, vegAgeYears: 45, priority: 2 };
  }
  if (lu === 'farmland' || lu === 'farm' || lu === 'orchard' || lu === 'vineyard' || lu === 'allotments') {
    return { vegType: VEG_TYPES.CROPLAND, vegAgeYears: 1, priority: 2 };
  }
  if (lu === 'meadow' || lu === 'grass' || lu === 'village_green' || lu === 'recreation_ground' || nat === 'grassland') {
    return { vegType: VEG_TYPES.GRASS, vegAgeYears: 3, priority: 1 };
  }
  if (nat === 'scrub' || nat === 'heath') return { vegType: VEG_TYPES.SHRUB, vegAgeYears: 8, priority: 2 };
  if (nat === 'wetland' || lu === 'wetland') return { vegType: VEG_TYPES.WETLAND, vegAgeYears: 10, priority: 4 };
  if (nat === 'bare_rock' || nat === 'scree' || lu === 'quarry' || lu === 'brownfield') {
    return { vegType: VEG_TYPES.BARE, vegAgeYears: 0, priority: 3 };
  }
  if (
    lu === 'residential' || lu === 'commercial' || lu === 'industrial' ||
    lu === 'retail' || lu === 'construction' || lu === 'railway'
  ) {
    return { vegType: VEG_TYPES.URBAN, vegAgeYears: 0, priority: 5 };
  }
  return null;
}

function extractWayPoints(el: RawOverpassElement, nodeIndex: ReadonlyMap<number, LonLatPoint>): LonLatPoint[] {
  const pts: LonLatPoint[] = [];
  if (Array.isArray(el.geometry) && el.geometry.length > 0) {
    for (const g of el.geometry) {
      if (Number.isFinite(g.lon) && Number.isFinite(g.lat)) pts.push([g.lon, g.lat]);
    }
    return pts;
  }
  if (Array.isArray(el.nodes)) {
    for (const nid of el.nodes) {
      const pt = nodeIndex.get(nid);
      if (pt) pts.push(pt);
    }
  }
  return pts;
}

/** Parses a raw Overpass JSON payload into typed waterways, buildings, landuse, and flood defences. */
export function parseOverpassResponse(
  raw: unknown,
  bbox: GeoBbox,
  mirrorUsed: string,
  attempts: number,
): OsmFeatureCollection {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { elements?: unknown }).elements)) {
    throw new OpenDataDemError('open_data_decode_error', 'Overpass response is missing an elements array.');
  }
  const elements = (raw as { elements: RawOverpassElement[] }).elements;
  const nodeIndex = new Map<number, LonLatPoint>();
  for (const el of elements) {
    if (el.type === 'node' && typeof el.id === 'number' && Number.isFinite(el.lon) && Number.isFinite(el.lat)) {
      nodeIndex.set(el.id, [el.lon!, el.lat!]);
    }
  }

  const waterways: OsmWaterwayFeature[] = [];
  const buildings: OsmBuildingFeature[] = [];
  const landuse: OsmLanduseFeature[] = [];
  const defences: OsmDefenceFeature[] = [];

  for (const el of elements) {
    if (el.type !== 'way' || typeof el.id !== 'number' || !el.tags) continue;
    const pts = extractWayPoints(el, nodeIndex);
    if (pts.length < 2) continue;
    const tags = el.tags;

    if (tags.waterway && VALID_WATERWAYS.has(tags.waterway.toLowerCase())) {
      waterways.push({
        id: el.id,
        kind: tags.waterway.toLowerCase() as OsmWaterwayKind,
        widthM: parsePositiveMeters(tags.width, 0.5, 250),
        name: tags.name?.slice(0, 64),
        points: pts,
      });
    }
    if (tags.building && tags.building.toLowerCase() !== 'no' && pts.length >= 3) {
      const { occupancy, stories } = classifyBuilding(tags);
      const heightM = parsePositiveMeters(tags.height, 2, 400);
      buildings.push({ id: el.id, occupancy, stories, ring: pts, ...(heightM !== undefined ? { heightM } : {}) });
    }
    const lu = classifyLanduse(tags);
    if (lu && pts.length >= 3) landuse.push({ id: el.id, ...lu, ring: pts });

    const mm = (tags.man_made ?? '').toLowerCase();
    const barrier = (tags.barrier ?? '').toLowerCase();
    if (mm === 'dyke' || mm === 'embankment' || barrier === 'retaining_wall' || tags.flood_wall !== undefined) {
      const kind: OsmDefenceKind = mm === 'dyke' || mm === 'embankment' ? 'levee' : 'floodwall';
      const heightM = parsePositiveMeters(tags.height, 0.3, 15) ?? (kind === 'levee' ? 1.6 : 1.5);
      defences.push({ id: el.id, kind, heightM, points: pts });
    }
  }

  return {
    bbox,
    waterways,
    buildings,
    landuse,
    defences,
    counts: {
      waterways: waterways.length,
      buildings: buildings.length,
      landuse: landuse.length,
      defences: defences.length,
    },
    mirrorUsed,
    attempts,
  };
}
