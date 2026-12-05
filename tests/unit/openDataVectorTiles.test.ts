import { describe, expect, it } from 'vitest';
import { VEG_TYPES } from '../../src/core/state/vegetationSpecs';
import { type GeoBbox, tileXToLon, tileYToLat } from '../../src/io/openData/geoBbox';
import { decodeMvtTile, mvtRingArea } from '../../src/io/openData/mvtDecode';
import { fetchMapFeatures } from '../../src/io/openData/openMapFeatures';
import { fetchOsmFeatures } from '../../src/io/openData/osmFetcher';
import { type FetchLike } from '../../src/io/openData/terrariumFetcher';
import { extractTileFeatures, OMT_LAYERS } from '../../src/io/openData/vectorTileFeatures';
import { fetchVectorTileFeatures, MAX_VECTOR_TILES } from '../../src/io/openData/vectorTileFetcher';
import { encodeTestTile, hole, rect, type TestLayer } from './mvtTestEncoder';

const TILE = { z: 14, x: 8554, y: 5689 } as const;
/** A bbox strictly inside one z14 tile (Elztal, Black Forest). */
const IN_TILE_BBOX: GeoBbox = {
  west: tileXToLon(TILE.x + 0.1, 14), east: tileXToLon(TILE.x + 0.9, 14),
  north: tileYToLat(TILE.y + 0.1, 14), south: tileYToLat(TILE.y + 0.9, 14),
};
const TEMPLATE = 'https://tiles.example.org/planet/v1/{z}/{x}/{y}.pbf';

function sampleLayers(): TestLayer[] {
  return [
    {
      name: 'building',
      features: [
        { type: 3, props: { render_height: 9, render_min_height: 0 }, parts: [rect(1000, 1000, 1100, 1080), rect(2000, 2000, 2050, 2040)] },
        { type: 3, props: { render_height: 12, render_min_height: 6 }, parts: [rect(1200, 1200, 1300, 1300)] },
        { type: 3, props: { render_height: 4 }, parts: [rect(4090, 500, 4200, 600)] }, // centroid in the next tile
      ],
    },
    {
      name: 'waterway',
      features: [
        { type: 2, props: { class: 'stream', name: 'Elz' }, parts: [[[0, 2048], [4096, 2100]]] },
        { type: 2, props: { class: 'riverbank' }, parts: [[[0, 0], [10, 10]]] },
      ],
    },
    {
      name: 'landcover',
      features: [{ type: 3, props: { class: 'wood', subclass: 'forest' }, parts: [rect(0, 0, 4096, 4096), hole(100, 100, 400, 400)] }],
    },
    {
      name: 'landuse',
      features: [{ type: 3, props: { class: 'industrial' }, parts: [rect(1900, 1900, 2100, 2100)] }],
    },
    { name: 'poi', features: [{ type: 1, props: { class: 'shop', subclass: 'bakery' }, parts: [[[1050, 1040]]] }] },
    { name: 'transportation', features: [{ type: 2, props: { class: 'primary' }, parts: [[[0, 0], [4096, 4096]]] }] },
  ];
}

function tileFetch(tileBytes: Uint8Array<ArrayBuffer> | null, log: string[] = [], tileStatus = 200): FetchLike {
  return async (input) => {
    const url = String(input);
    log.push(url);
    if (url.endsWith('/planet')) return new Response(JSON.stringify({ tiles: [TEMPLATE] }), { status: 200 });
    if (url.startsWith('https://tiles.example.org/')) {
      return tileBytes && tileStatus === 200 ? new Response(tileBytes, { status: 200 }) : new Response(null, { status: tileStatus });
    }
    return new Response('<html>busy</html>', { status: 200 });
  };
}

describe('MVT decoder', () => {
  it('round-trips layers, properties and geometry; skips unwanted layers', () => {
    const layers = decodeMvtTile(encodeTestTile(sampleLayers()));
    expect(layers.map((l) => l.name)).toEqual(['building', 'waterway', 'landcover', 'landuse', 'poi', 'transportation']);
    const b = layers[0]!.features[0]!;
    expect(b.type).toBe(3);
    expect(b.props).toEqual({ render_height: 9, render_min_height: 0 });
    expect(b.parts[0]).toEqual(rect(1000, 1000, 1100, 1080));
    expect(mvtRingArea(b.parts[0]!)).toBeGreaterThan(0);
    expect(mvtRingArea(layers[2]!.features[0]!.parts[1]!)).toBeLessThan(0);
    expect(decodeMvtTile(encodeTestTile(sampleLayers()), OMT_LAYERS).map((l) => l.name)).not.toContain('transportation');
  });

  it('throws on truncated input instead of returning half a tile', () => {
    const bytes = encodeTestTile(sampleLayers());
    expect(() => decodeMvtTile(bytes.subarray(0, Math.floor(bytes.length / 2)))).toThrow(RangeError);
  });
});

describe('OpenMapTiles → OSM features', () => {
  it('keeps footprints owned by the tile, maps heights, waterways, land cover holes and POI/zone use', () => {
    const batch = extractTileFeatures(decodeMvtTile(encodeTestTile(sampleLayers()), OMT_LAYERS), TILE, 1);
    // Two ground footprints from the multipolygon; the raised part and the neighbour-tile building are skipped.
    expect(batch.buildings).toHaveLength(2);
    expect(batch.buildings.every((b) => b.stories === 3 && b.heightM === 9)).toBe(true);
    expect(batch.waterways).toHaveLength(1);
    expect(batch.waterways[0]).toMatchObject({ kind: 'stream', name: 'Elz' });
    const forest = batch.landuse.find((l) => l.vegType === VEG_TYPES.DECIDUOUS_FOREST);
    expect(forest?.holes).toHaveLength(1);
    expect(batch.occupancyZones).toEqual([expect.objectContaining({ occupancy: 'industrial' })]);
    expect(batch.occupancyPoints).toEqual([expect.objectContaining({ occupancy: 'commercial' })]);
    // Tile-local → WGS84: x = 1000/4096 of the tile width east of the tile's west edge.
    const lon0 = batch.buildings[0]!.ring[0]![0];
    expect(lon0).toBeCloseTo(tileXToLon(TILE.x + 1000 / 4096, 14), 9);
  });
});

describe('Vector tile fetcher', () => {
  it('resolves the TileJSON, fetches the covering tile and assigns building use (POI beats zone)', async () => {
    const log: string[] = [];
    const osm = await fetchVectorTileFeatures(IN_TILE_BBOX, { fetchFn: tileFetch(encodeTestTile(sampleLayers()), log) });
    expect(log[1]).toBe('https://tiles.example.org/planet/v1/14/8554/5689.pbf');
    expect(osm.source).toBe('vector-tiles');
    expect(osm.counts.buildings).toBe(2);
    expect(osm.buildings.map((b) => b.occupancy).sort()).toEqual(['commercial', 'industrial']);
  });

  it('accepts gzip-compressed tiles and treats 404 as an empty tile', async () => {
    const raw = encodeTestTile(sampleLayers());
    const gz = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
    expect((await fetchVectorTileFeatures(IN_TILE_BBOX, { fetchFn: tileFetch(gz) })).counts.buildings).toBe(2);
    expect((await fetchVectorTileFeatures(IN_TILE_BBOX, { fetchFn: tileFetch(null, [], 404) })).counts.buildings).toBe(0);
  });

  it('fails loudly on server errors and on areas beyond the tile limit', async () => {
    await expect(fetchVectorTileFeatures(IN_TILE_BBOX, { fetchFn: tileFetch(null, [], 500) })).rejects.toThrow(/HTTP 500/);
    // ~7 × 7 km at 80° N: allowed as a simulation area, but Mercator tiles are tiny there (> 160 tiles).
    const polar: GeoBbox = { west: 10, east: 10.362, south: 80, north: 80.063 };
    const log: string[] = [];
    await expect(fetchVectorTileFeatures(polar, { fetchFn: tileFetch(null, log) })).rejects.toThrow(`limit ${MAX_VECTOR_TILES}`);
    expect(log).toHaveLength(0); // refused before any request
  });
});

describe('Map features: tiles first, Overpass for levees and as fallback', () => {
  const noSleep = async (): Promise<void> => undefined;
  const leveePayload = {
    elements: [{
      type: 'way', id: 7, tags: { man_made: 'dyke' },
      geometry: [{ lat: IN_TILE_BBOX.south + 0.001, lon: IN_TILE_BBOX.west + 0.001 }, { lat: IN_TILE_BBOX.south + 0.002, lon: IN_TILE_BBOX.west + 0.004 }],
    }],
  };

  it('merges levees from Overpass into the tile result', async () => {
    const tiles = tileFetch(encodeTestTile(sampleLayers()));
    const fetchFn: FetchLike = async (input, init) =>
      String(input).includes('overpass') ? new Response(JSON.stringify(leveePayload), { status: 200 }) : tiles(input, init);
    const early: Array<{ pending?: boolean; defences: number }> = [];
    const osm = await fetchMapFeatures(IN_TILE_BBOX, {
      fetchFn, overpass: { mirrors: ['https://overpass.test/api'], sleepFn: noSleep },
      onTiles: (e) => early.push({ pending: e.defencesPending, defences: e.counts.defences }),
    });
    expect(early).toEqual([{ pending: true, defences: 0 }]);
    expect(osm.defencesPending).toBeUndefined();
    expect(osm.counts).toMatchObject({ buildings: 2, defences: 1 });
    expect(osm.defencesUnavailable).toBeUndefined();
  });

  it('keeps the tile data and flags missing levees when every Overpass mirror is busy', async () => {
    const osm = await fetchMapFeatures(IN_TILE_BBOX, {
      fetchFn: tileFetch(encodeTestTile(sampleLayers())),
      overpass: { mirrors: ['https://overpass-a.test/api', 'https://overpass-b.test/api'], sleepFn: noSleep },
    });
    expect(osm.counts.buildings).toBe(2);
    expect(osm.defencesUnavailable).toBe(true);
  });

  it('falls back to the full Overpass query when the tile CDN is down and the area is small', async () => {
    const small: GeoBbox = { west: 7.95, east: 7.96, south: 48.09, north: 48.097 };
    const fetchFn: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes('overpass')) return new Response(JSON.stringify(leveePayload), { status: 200 });
      return new Response(null, { status: 503 });
    };
    const osm = await fetchMapFeatures(small, { fetchFn, overpass: { mirrors: ['https://overpass.test/api'], sleepFn: noSleep } });
    expect(osm.source).toBe('overpass');
  });
});

describe('Overpass busy-server handling (regression: HTML error page with HTTP 200)', () => {
  it('moves on to the next mirror after an HTML page or a runtime-error remark', async () => {
    const calls: string[] = [];
    const fetchFn: FetchLike = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('mirror-a')) return new Response('<html>Dispatcher_Client::request_read_and_idx::timeout</html>', { status: 200 });
      if (url.includes('mirror-b')) return new Response(JSON.stringify({ elements: [], remark: 'runtime error: Query timed out' }), { status: 200 });
      return new Response(JSON.stringify({ elements: [] }), { status: 200 });
    };
    const res = await fetchOsmFeatures(IN_TILE_BBOX, {
      fetchFn, maxAreaKm2: 100, maxRetriesPerMirror: 1, sleepFn: async () => undefined,
      mirrors: ['https://mirror-a.test/api', 'https://mirror-b.test/api', 'https://mirror-c.test/api'],
    });
    expect(res.mirrorUsed).toBe('https://mirror-c.test/api');
    expect(calls).toHaveLength(3);
  });
});
