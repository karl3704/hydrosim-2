import { describe, expect, it } from 'vitest';
import { SOIL_MATERIAL_IDS } from '../../src/core/state/soilProfiles';
import { VEG_TYPES } from '../../src/core/state/vegetationSpecs';
import { createTranslator } from '../../src/i18n/i18n';
import { type RawDemGrid } from '../../src/io/lidarDem';
import {
  applyMeteoToScenario,
  applyOsmFeaturesToScenario,
  buildEnrichedOpenDataScenario,
  buildOpenDataScenarioFromDem,
  buildOpenMeteoUrl,
  buildOverpassQuery,
  createOpenDataPostProcessor,
  fetchOpenMeteoHyetograph,
  fetchOsmFeatures,
  MAX_OSM_BBOX_AREA_KM2,
  OPEN_DATA_HISTORICAL_STORM_HINTS,
  OPEN_METEO_ARCHIVE_URL,
  OPEN_METEO_FORECAST_URL,
  OpenDataDemError,
  OSM_OVERPASS_MIRRORS,
  type FetchLike,
  type GeoBbox,
} from '../../src/io/openData/demFetcher';
import { decodeFloat32Base64, decodeUint8Rle } from '../../src/io/rasterEncoding';
import {
  deserializeScenario,
  hydrateScenarioToArena,
  serializeScenario,
  validateScenarioFileV1,
} from '../../src/io/scenarioCodec';
import { SceneManager } from '../../src/renderer/sceneManager';
import { SimController } from '../../src/ui/simController';
import { createInProcessWorkerPair } from './openDataTestHelpers';

/** Small ~1.5 × 1.5 km (~2.25 km² <= 4 km²) synthetic valley bbox. */
const SMALL_BBOX: GeoBbox = { west: 6.980, south: 50.510, east: 7.001, north: 50.5235 };
/** Larger ~3.5 × 3.0 km (~10.5 km² > 4 km²) bbox rejected for Overpass. */
const LARGE_BBOX: GeoBbox = { west: 6.960, south: 50.500, east: 7.010, north: 50.527 };

function createSyntheticValleyDem(width = 64, height = 64, cellSize = 24): RawDemGrid {
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const ny = y / (height - 1);
    for (let x = 0; x < width; x++) {
      const nx = x / (width - 1);
      data[y * width + x] = Math.fround(180 + 18 * Math.pow(nx - 0.5, 2) + 12 * (1 - ny));
    }
  }
  return {
    width, height, cellSizeX: cellSize, cellSizeY: cellSize,
    data, noDataValue: null, crs: 'EPSG:3857', sourceFormat: 'aws-terrarium',
  };
}

const pt = (lat: number, lon: number) => ({ lat, lon });
const boxGeom = (s: number, w: number, n: number, e: number) => [pt(n, w), pt(n, e), pt(s, e), pt(s, w), pt(n, w)];

function buildMockOverpassPayload() {
  return {
    version: 0.6,
    elements: [
      {
        type: 'way', id: 101, tags: { waterway: 'river', name: 'Test Ahr', width: '16' },
        geometry: [pt(50.5225, 6.9905), pt(50.5170, 6.9905), pt(50.5110, 6.9905)],
      },
      {
        type: 'way', id: 201, tags: { building: 'residential', 'building:levels': '3' },
        geometry: boxGeom(50.5175, 6.9840, 50.5190, 6.9860),
      },
      {
        type: 'way', id: 202, tags: { building: 'industrial' },
        geometry: boxGeom(50.5145, 6.9945, 50.5160, 6.9970),
      },
      {
        type: 'way', id: 301, tags: { landuse: 'forest', leaf_type: 'needleleaved' },
        geometry: boxGeom(50.5195, 6.9805, 50.5230, 6.9850),
      },
      {
        type: 'way', id: 302, tags: { landuse: 'residential' },
        geometry: boxGeom(50.5165, 6.9835, 50.5192, 6.9870),
      },
      {
        type: 'way', id: 401, tags: { man_made: 'dyke', height: '2.2' },
        geometry: [pt(50.5200, 6.9882), pt(50.5140, 6.9882)],
      },
      { type: 'node', id: 9001, lat: 50.5190, lon: 6.9930 },
      { type: 'node', id: 9002, lat: 50.5150, lon: 6.9930 },
      { type: 'way', id: 402, nodes: [9001, 9002], tags: { flood_wall: 'yes', height: '1.8 m' } },
    ],
  };
}

describe('OSM Overpass direct CORS fetcher (mirror fallback, exponential backoff & <= 4 km² guard)', () => {
  it('enforces <= 4 km² bbox area limit and builds valid Overpass QL query', async () => {
    expect(MAX_OSM_BBOX_AREA_KM2).toBe(4);
    const q = buildOverpassQuery(SMALL_BBOX, 20);
    expect(q).toContain('[out:json][timeout:20];');
    expect(q).toContain('way["waterway"');
    expect(q).toContain('way["building"]');
    expect(q).toContain('way["man_made"');
    expect(q).toContain('out body geom;');

    await expect(fetchOsmFeatures(LARGE_BBOX)).rejects.toSatisfy(
      (err: unknown) => err instanceof OpenDataDemError && err.code === 'open_data_bbox_too_large',
    );
  });

  it('retries 429 with exponential backoff and falls back to the second Overpass mirror', async () => {
    const calledUrls: string[] = [];
    const delays: number[] = [];
    const mockFetch: FetchLike = async (input) => {
      const url = String(input);
      calledUrls.push(url);
      if (url === OSM_OVERPASS_MIRRORS[0]) return new Response('Too Many Requests', { status: 429 });
      if (url === OSM_OVERPASS_MIRRORS[1]) {
        return new Response(JSON.stringify(buildMockOverpassPayload()), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('Not Found', { status: 404 });
    };

    const result = await fetchOsmFeatures(SMALL_BBOX, {
      fetchFn: mockFetch,
      maxRetriesPerMirror: 3,
      baseDelayMs: 100,
      sleepFn: async (ms) => { delays.push(ms); },
    });

    expect(calledUrls).toEqual([
      OSM_OVERPASS_MIRRORS[0], OSM_OVERPASS_MIRRORS[0], OSM_OVERPASS_MIRRORS[0], OSM_OVERPASS_MIRRORS[1],
    ]);
    expect(delays).toEqual([100, 200]);
    expect(result.mirrorUsed).toBe(OSM_OVERPASS_MIRRORS[1]);
    expect(result.attempts).toBe(4);
    expect(result.counts).toEqual({ waterways: 1, buildings: 2, landuse: 2, defences: 2 });
    expect(result.buildings[0]!.occupancy).toBe('residential');
    expect(result.buildings[0]!.stories).toBe(3);
    expect(result.buildings[1]!.occupancy).toBe('industrial');
    expect(result.landuse[0]!.vegType).toBe(VEG_TYPES.CONIFEROUS_FOREST);
    expect(result.landuse[1]!.vegType).toBe(VEG_TYPES.URBAN);
    expect(result.defences.map((d) => d.kind)).toEqual(['levee', 'floodwall']);
    expect(result.defences[1]!.heightM).toBeCloseTo(1.8, 3);
  });
});

describe('OSM rasterization into ScenarioFileV1 (stream-burning, buildings, urban sealing, defences)', () => {
  it('burns waterways into DEM, registers non-overlapping buildings, seals urban topsoil, and adds defences', async () => {
    const dem = createSyntheticValleyDem(64, 64, 24);
    const base = buildOpenDataScenarioFromDem(dem, { targetSize: 64, name: 'Mock Ahr' });
    const baseZ = decodeFloat32Base64(base.scenario.rasters.elevationB64, 64 * 64, 'baseZ');

    const osm = await fetchOsmFeatures(SMALL_BBOX, {
      fetchFn: async () => new Response(JSON.stringify(buildMockOverpassPayload()), { status: 200 }),
    });
    const applied = applyOsmFeaturesToScenario(base.scenario, SMALL_BBOX, osm);
    validateScenarioFileV1(applied.scenario);

    expect(applied.stats.burnedChannelCells).toBeGreaterThan(20);
    expect(applied.stats.buildingsAdded).toBe(2);
    expect(applied.stats.defencesAdded).toBe(2);
    expect(applied.stats.landuseCellsUpdated).toBeGreaterThan(10);

    const burnedZ = decodeFloat32Base64(applied.scenario.rasters.elevationB64, 64 * 64, 'burnedZ');
    let loweredCells = 0;
    let maxDrop = 0;
    for (let i = 0; i < baseZ.length; i++) {
      const drop = baseZ[i]! - burnedZ[i]!;
      if (drop > 0.1) { loweredCells++; if (drop > maxDrop) maxDrop = drop; }
    }
    expect(loweredCells).toBe(applied.stats.burnedChannelCells);
    expect(maxDrop).toBeGreaterThanOrEqual(1.4);

    const lu = decodeUint8Rle(applied.scenario.rasters.landuseRle!, 64 * 64, 'lu');
    expect(lu.includes(VEG_TYPES.CONIFEROUS_FOREST)).toBe(true);
    expect(lu.includes(VEG_TYPES.URBAN)).toBe(true);
    const hydrated = hydrateScenarioToArena(applied.scenario);
    let sealedCells = 0;
    for (let i = 0; i < hydrated.arena.cellCount; i++) {
      if (hydrated.arena.layerMatId[i] === SOIL_MATERIAL_IDS.URBAN_SEALED) sealedCells++;
    }
    expect(sealedCells).toBeGreaterThan(0);
    expect(applied.scenario.v2Data?.buildings.length).toBe(2);
    expect(applied.scenario.v2Data?.defences.length).toBe(2);
    // Session 28.1: sealed town cells and roofs get a sewer with the default capacity; the validator guards the range.
    expect(applied.scenario.v2Data?.drainage).toEqual({ capacityMmPerHr: 25 });
    const badDrainage = { ...applied.scenario, v2Data: { ...applied.scenario.v2Data!, drainage: { capacityMmPerHr: -1 } } };
    expect(() => validateScenarioFileV1(badDrainage)).toThrow(/drainage/);
    expect(applied.scenario.v2Data?.defences[0]!.faces!.length).toBeGreaterThan(3);
  });
});

describe('Open-Meteo direct CORS fetcher & StormHyetograph + snowline elevation mapping', () => {
  it('builds forecast and historical archive URLs and validates date spans', () => {
    const forecastUrl = buildOpenMeteoUrl({ latitude: 50.517, longitude: 6.99, mode: 'forecast', forecastDays: 2 });
    expect(forecastUrl.startsWith(OPEN_METEO_FORECAST_URL)).toBe(true);
    expect(forecastUrl).toContain('hourly=precipitation%2Ctemperature_2m');
    expect(forecastUrl).toContain('forecast_days=2');

    const histUrl = buildOpenMeteoUrl({
      latitude: 50.517, longitude: 6.99, mode: 'historical', startDate: '2021-07-14', endDate: '2021-07-15',
    });
    expect(histUrl.startsWith(OPEN_METEO_ARCHIVE_URL)).toBe(true);
    expect(histUrl).toContain('start_date=2021-07-14');
    expect(histUrl).toContain('end_date=2021-07-15');

    expect(() => buildOpenMeteoUrl({
      latitude: 50.5, longitude: 7.0, mode: 'historical', startDate: '2021-07-01', endDate: '2021-07-25',
    })).toThrow(OpenDataDemError);
    expect(OPEN_DATA_HISTORICAL_STORM_HINTS['ahr-valley']).toEqual({ startDate: '2021-07-14', endDate: '2021-07-15' });
  });

  it('parses hourly precipitation, temperature, null gaps, and reference elevation into StormHyetograph', async () => {
    const mockResponse = {
      latitude: 50.52, longitude: 6.99, elevation: 284.5,
      hourly: {
        time: ['2021-07-14T12:00', '2021-07-14T13:00', '2021-07-14T14:00', '2021-07-14T15:00'],
        precipitation: [4.2, 22.8, null, 8.5],
        temperature_2m: [14.1, 13.4, null, 12.0],
      },
    };
    const meteo = await fetchOpenMeteoHyetograph({
      latitude: 50.517, longitude: 6.99, mode: 'historical', startDate: '2021-07-14', endDate: '2021-07-14',
      fetchFn: async () => new Response(JSON.stringify(mockResponse), { status: 200 }),
    });

    expect(meteo.referenceElevationM).toBe(284.5);
    expect(meteo.durationHours).toBe(4);
    expect(meteo.totalPrecipitationMm).toBeCloseTo(35.5, 1);
    expect(meteo.peakIntensityMmPerHr).toBeCloseTo(22.8, 1);
    expect(meteo.minTempC).toBeCloseTo(12.0, 1);
    expect(meteo.maxTempC).toBeCloseTo(14.1, 1);
    expect(meteo.hyetograph.segments).toEqual([
      { durationSec: 3600, intensityMmPerHr: 4.2, tempC: 14.1 },
      { durationSec: 3600, intensityMmPerHr: 22.8, tempC: 13.4 },
      { durationSec: 3600, intensityMmPerHr: 0, tempC: 13.4 },
      { durationSec: 3600, intensityMmPerHr: 8.5, tempC: 12 },
    ]);

    const dem = createSyntheticValleyDem(32, 32, 30);
    const base = buildOpenDataScenarioFromDem(dem, { targetSize: 32, name: 'Meteo Test' });
    const withMeteo = applyMeteoToScenario(base.scenario, meteo);
    expect(withMeteo.hyetograph.segments.length).toBe(4);
    expect(withMeteo.v2Data?.snowRefElevationM).toBe(284.5);
  });
});

describe('End-to-end enriched Online Open-Data scenario (DEM + OSM + Open-Meteo -> SimController -> SWE)', () => {
  it('runs SWE + v2 buildings/defences with mass error < 1e-6 and lossless JSON roundtrip', async () => {
    const dem = createSyntheticValleyDem(32, 32, 48);
    const osm = await fetchOsmFeatures(SMALL_BBOX, {
      fetchFn: async () => new Response(JSON.stringify(buildMockOverpassPayload()), { status: 200 }),
    });
    const meteo = await fetchOpenMeteoHyetograph({
      latitude: 50.517, longitude: 6.99, mode: 'forecast', forecastDays: 1,
      fetchFn: async () => new Response(JSON.stringify({
        elevation: 215,
        hourly: {
          time: ['2026-12-03T00:00', '2026-12-03T01:00'],
          precipitation: [30, 15],
          temperature_2m: [9.5, 8.2],
        },
      }), { status: 200 }),
    });

    const built = buildEnrichedOpenDataScenario(dem, SMALL_BBOX, { targetSize: 32, name: 'Ahr Enriched' }, { osm, meteo });
    expect(built.scenario.provenance?.source).toBe('open-data');
    expect(built.scenario.v2Data?.buildings.length).toBeGreaterThanOrEqual(2);
    expect(built.scenario.v2Data?.defences.length).toBeGreaterThanOrEqual(2);
    expect(built.scenario.v2Data?.snowRefElevationM).toBe(215);

    const postProcessScenario = createOpenDataPostProcessor(dem, SMALL_BBOX, { osm, meteo });
    const { client, runtime } = createInProcessWorkerPair();
    const renderer = new SceneManager({ initialQuality: 'pi5', autoStartLoop: false });
    const controller = new SimController({ workerClient: client, renderer, initialQuality: 'pi5' });
    try {
      const loaded = controller.loadOpenDataDem(dem, { targetSize: 32, name: 'Ahr Enriched', postProcessScenario });
      expect(loaded).not.toBeNull();
      for (let i = 0; i < 6; i++) controller.stepOnce(2);
      const state = controller.getState();
      expect(state.telemetry).not.toBeNull();
      expect(state.telemetry!.massBalance.relativeError).toBeLessThan(1e-6);
      expect(state.v2?.buildings.length).toBeGreaterThanOrEqual(2);
      expect(state.v2?.defences.length).toBeGreaterThanOrEqual(2);
      expect(state.hyetograph.segments[0]!.intensityMmPerHr).toBe(30);

      const exported = controller.exportScenarioJson(false);
      expect(exported).not.toBeNull();
      const roundtrip = deserializeScenario(serializeScenario(exported!.scenario, false));
      expect(roundtrip.v2Data?.buildings.length).toBe(exported!.scenario.v2Data?.buildings.length);
      expect(roundtrip.v2Data?.defences.length).toBe(exported!.scenario.v2Data?.defences.length);
      expect(roundtrip.v2Data?.snowRefElevationM).toBe(215);
    } finally {
      controller.dispose();
      runtime.dispose();
    }

    const tEn = createTranslator('en');
    const tDe = createTranslator('de');
    expect(tEn('panel.openData.osmSummary', { waterways: 1, buildings: 2, landuse: 2, defences: 2 })).toContain('2 buildings');
    expect(tDe('panel.openData.osmSummary', { waterways: 1, buildings: 2, landuse: 2, defences: 2 })).toContain('2 Gebäude');
    expect(tDe('panel.openData.meteoSummary', {
      hours: 48, totalMm: '35,5', peakMmHr: '22,8', minT: '12,0', maxT: '14,1', elevM: 285,
    })).toContain('Ref. 285 m');
  });
});
