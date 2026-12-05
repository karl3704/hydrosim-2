import { type BuildingOccupancy } from '../../core/v2/buildingValidation';
import { tileXToLon, tileYToLat, type TileCoord } from './geoBbox';
import { type MvtFeature, type MvtLayer, mvtRingArea } from './mvtDecode';
import {
  classifyLanduse,
  type LonLatPoint,
  type OsmBuildingFeature,
  type OsmLanduseFeature,
  type OsmWaterwayFeature,
  type OsmWaterwayKind,
} from './osmParser';

/**
 * Converts decoded OpenMapTiles-schema vector tiles (OpenFreeMap) into the importer's OSM feature types,
 * so the existing rasterizer stays the single place that writes buildings, land use and channels.
 */

/** Layers of the OpenMapTiles schema the importer reads; every other layer is skipped while decoding. */
export const OMT_LAYERS = ['building', 'waterway', 'landcover', 'landuse', 'poi'] as const;

/** Assumed storey height for turning a rendered height [m] into storeys. */
const STOREY_M = 3;

const WATERWAY_CLASSES = new Set<string>(['river', 'stream', 'canal', 'drain', 'ditch']);
const NATURAL_SUBCLASSES = new Set<string>(['wood', 'scrub', 'heath', 'grassland', 'wetland', 'bare_rock', 'scree']);
const LANDCOVER_CLASS_TAGS: Readonly<Record<string, Record<string, string>>> = {
  wood: { natural: 'wood' },
  grass: { landuse: 'grass' },
  farmland: { landuse: 'farmland' },
  wetland: { natural: 'wetland' },
  rock: { natural: 'bare_rock' },
};
const OCCUPANCY_BY_LANDUSE: Readonly<Record<string, BuildingOccupancy>> = {
  commercial: 'commercial', retail: 'commercial',
  industrial: 'industrial', railway: 'industrial', garages: 'industrial',
  hospital: 'infrastructure', school: 'infrastructure', university: 'infrastructure',
  college: 'infrastructure', kindergarten: 'infrastructure', military: 'infrastructure',
};
/** POI classes/subclasses (OpenMapTiles `poi` layer) that reveal what a building is used for. */
const INFRA_POIS = new Set<string>([
  'school', 'college', 'university', 'kindergarten', 'hospital', 'clinic', 'police', 'fire_station',
  'town_hall', 'library', 'courthouse', 'prison', 'place_of_worship',
]);
const COMMERCIAL_POI_CLASSES = new Set<string>([
  'shop', 'grocery', 'clothing_store', 'bakery', 'alcohol_shop', 'butcher', 'florist', 'furniture', 'hardware',
  'jewelry', 'optician', 'bar', 'beer', 'cafe', 'fast_food', 'restaurant', 'ice_cream', 'bank', 'lodging',
  'pharmacy', 'car', 'doctors', 'office', 'cinema', 'theatre', 'shoe', 'gift', 'mobile_phone', 'music', 'pet',
]);
const INDUSTRIAL_POI_CLASSES = new Set<string>(['industrial', 'fuel', 'warehouse']);

function poiOccupancy(props: MvtFeature['props']): BuildingOccupancy | null {
  const cls = str(props.class);
  const sub = str(props.subclass);
  if (INFRA_POIS.has(sub) || INFRA_POIS.has(cls)) return 'infrastructure';
  if (INDUSTRIAL_POI_CLASSES.has(cls) || INDUSTRIAL_POI_CLASSES.has(sub)) return 'industrial';
  if (COMMERCIAL_POI_CLASSES.has(cls)) return 'commercial';
  return null;
}

export interface TileFeatureBatch {
  readonly buildings: OsmBuildingFeature[];
  readonly waterways: OsmWaterwayFeature[];
  readonly landuse: OsmLanduseFeature[];
  /** Urban land-use polygons that set the occupancy of buildings inside them. */
  readonly occupancyZones: Array<{ readonly occupancy: BuildingOccupancy; readonly ring: readonly LonLatPoint[] }>;
  /** Shops, schools, hospitals … as points: a building containing one takes that use (stronger than zones). */
  readonly occupancyPoints: Array<{ readonly occupancy: BuildingOccupancy; readonly point: LonLatPoint }>;
}

function tileToLonLat(tile: TileCoord, extent: number): (p: readonly [number, number]) => LonLatPoint {
  return ([px, py]) => [tileXToLon(tile.x + px / extent, tile.z), tileYToLat(tile.y + py / extent, tile.z)];
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.toLowerCase() : '';
}

/** Splits MVT polygon parts into outer rings, each with the hole rings that follow it. */
export function groupPolygonRings(
  parts: MvtFeature['parts'],
): Array<{ outer: ReadonlyArray<readonly [number, number]>; holes: Array<ReadonlyArray<readonly [number, number]>> }> {
  const polys: Array<{ outer: ReadonlyArray<readonly [number, number]>; holes: Array<ReadonlyArray<readonly [number, number]>> }> = [];
  for (const ring of parts) {
    if (ring.length < 3) continue;
    const area = mvtRingArea(ring);
    if (area > 0) polys.push({ outer: ring, holes: [] });
    else if (area < 0 && polys.length > 0) polys[polys.length - 1]!.holes.push(ring);
  }
  return polys;
}

function landuseTags(layerName: string, props: MvtFeature['props']): Record<string, string> | null {
  const cls = str(props.class);
  if (layerName === 'landuse') return cls ? { landuse: cls } : null;
  const sub = str(props.subclass);
  if (sub) return NATURAL_SUBCLASSES.has(sub) ? { natural: sub } : { landuse: sub === 'forest' ? 'forest' : sub };
  return LANDCOVER_CLASS_TAGS[cls] ?? null;
}

/**
 * Extracts features from one decoded tile. Buildings are kept only by the tile that owns their centroid
 * (tile buffers repeat edge buildings in both neighbours); lines and land-use pieces are clipped per tile and
 * rasterize to the same cells, so their overlap is harmless.
 */
export function extractTileFeatures(layers: readonly MvtLayer[], tile: TileCoord, idStart: number): TileFeatureBatch {
  const out: TileFeatureBatch = { buildings: [], waterways: [], landuse: [], occupancyZones: [], occupancyPoints: [] };
  let nextId = idStart;
  for (const layer of layers) {
    const toLonLat = tileToLonLat(tile, layer.extent);
    for (const f of layer.features) {
      if (layer.name === 'building' && f.type === 3) {
        if (Number(f.props.render_min_height ?? 0) > 0) continue; // raised building parts are not footprints
        const heightM = Number(f.props.render_height);
        const stories = Number.isFinite(heightM) && heightM > 0
          ? Math.max(1, Math.min(60, Math.round(heightM / STOREY_M))) : 2;
        for (const { outer } of groupPolygonRings(f.parts)) {
          let cx = 0;
          let cy = 0;
          for (const [px, py] of outer) { cx += px; cy += py; }
          cx /= outer.length; cy /= outer.length;
          if (cx < 0 || cy < 0 || cx >= layer.extent || cy >= layer.extent) continue;
          out.buildings.push({
            id: nextId++, occupancy: 'residential', stories, ring: outer.map(toLonLat),
            ...(Number.isFinite(heightM) && heightM > 0 ? { heightM } : {}),
          });
        }
      } else if (layer.name === 'poi' && f.type === 1) {
        const occupancy = poiOccupancy(f.props);
        const p = f.parts[0]?.[0];
        if (occupancy && p) out.occupancyPoints.push({ occupancy, point: toLonLat(p) });
      } else if (layer.name === 'waterway' && f.type === 2) {
        const kind = str(f.props.class);
        if (!WATERWAY_CLASSES.has(kind)) continue;
        const name = typeof f.props.name === 'string' ? f.props.name.slice(0, 64) : undefined;
        for (const line of f.parts) {
          if (line.length < 2) continue;
          out.waterways.push({ id: nextId++, kind: kind as OsmWaterwayKind, ...(name ? { name } : {}), points: line.map(toLonLat) });
        }
      } else if ((layer.name === 'landcover' || layer.name === 'landuse') && f.type === 3) {
        const tags = landuseTags(layer.name, f.props);
        if (!tags) continue;
        const occupancy = layer.name === 'landuse' ? OCCUPANCY_BY_LANDUSE[tags.landuse ?? ''] : undefined;
        const lu = classifyLanduse(tags);
        for (const { outer, holes } of groupPolygonRings(f.parts)) {
          const ring = outer.map(toLonLat);
          if (occupancy) out.occupancyZones.push({ occupancy, ring });
          if (lu) {
            out.landuse.push({
              id: nextId++, ...lu, ring,
              ...(holes.length > 0 ? { holes: holes.map((h) => h.map(toLonLat)) } : {}),
            });
          }
        }
      }
    }
  }
  return out;
}

function pointInRing(lon: number, lat: number, ring: readonly LonLatPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!;
    const [xj, yj] = ring[j]!;
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function ringBox(ring: readonly LonLatPoint[]): { w: number; e: number; s: number; n: number } {
  let w = Infinity; let e = -Infinity; let s = Infinity; let n = -Infinity;
  for (const [lon, lat] of ring) { w = Math.min(w, lon); e = Math.max(e, lon); s = Math.min(s, lat); n = Math.max(n, lat); }
  return { w, e, s, n };
}

/**
 * Vector tiles carry no building type. Order of evidence: a shop/school/hospital POI inside the footprint,
 * then the land-use zone around the building's centroid, else residential (the most common OSM case).
 */
export function assignOccupancyFromZones(
  buildings: readonly OsmBuildingFeature[],
  zones: TileFeatureBatch['occupancyZones'],
  points: TileFeatureBatch['occupancyPoints'] = [],
): OsmBuildingFeature[] {
  if (zones.length === 0 && points.length === 0) return [...buildings];
  const boxes = zones.map((z) => ringBox(z.ring));
  return buildings.map((b) => {
    const bb = ringBox(b.ring);
    for (const { occupancy, point: [plon, plat] } of points) {
      if (plon < bb.w || plon > bb.e || plat < bb.s || plat > bb.n) continue;
      if (pointInRing(plon, plat, b.ring)) return { ...b, occupancy };
    }
    const lon = (bb.w + bb.e) / 2;
    const lat = (bb.s + bb.n) / 2;
    for (let i = 0; i < zones.length; i++) {
      const bx = boxes[i]!;
      if (lon < bx.w || lon > bx.e || lat < bx.s || lat > bx.n) continue;
      if (pointInRing(lon, lat, zones[i]!.ring)) return { ...b, occupancy: zones[i]!.occupancy };
    }
    return b;
  });
}
