import { describe, expect, it } from 'vitest';
import { createTranslator } from '../../src/i18n/i18n';
import { decodeFloat32Base64 } from '../../src/io/rasterEncoding';
import { hydrateScenarioToArena, validateScenarioFileV1 } from '../../src/io/scenarioCodec';
import {
  AWS_TERRARIUM_BASE_URL,
  buildCopernicusTileUrl,
  chooseTerrariumZoom,
  COPERNICUS_GLO30_BASE_URL,
  decodePngToRgba,
  decodeTerrariumPixel,
  fetchOnlineDem,
  fetchOnlineDemScenario,
  listCopernicusTiles,
  listTerrariumTiles,
  OPEN_DATA_REGION_PRESETS,
  OpenDataDemError,
  validateGeoBbox,
  type FetchLike,
  type GeoBbox,
} from '../../src/io/openData/demFetcher';
import { SceneManager } from '../../src/renderer/sceneManager';
import { formatNoticeMessage } from '../../src/ui/panels/noticeFormatter';
import { SimController } from '../../src/ui/simController';
import {
  buildRangeFetchMock,
  buildSyntheticCogTile,
  createInProcessWorkerPair,
  encodeTerrariumTilePng,
} from './openDataTestHelpers';

describe('GeoBbox validation, Web Mercator tiling & Copernicus naming', () => {
  it('validates all curated real-world presets and enforces invalid/too-large bbox bounds', () => {
    for (const preset of OPEN_DATA_REGION_PRESETS) {
      const m = validateGeoBbox(preset.bbox);
      expect(m.widthM).toBeGreaterThan(1_000);
      expect(m.heightM).toBeGreaterThan(1_000);
      expect(m.areaKm2).toBeLessThan(25);
      const z = chooseTerrariumZoom(preset.bbox, 16);
      expect(z).toBeGreaterThanOrEqual(11);
      expect(listTerrariumTiles(preset.bbox, z).tiles.length).toBeLessThanOrEqual(16);
    }

    const expectCode = (bbox: GeoBbox, code: string): void => {
      try {
        validateGeoBbox(bbox);
        expect.unreachable('Expected OpenDataDemError');
      } catch (err) {
        expect(err).toBeInstanceOf(OpenDataDemError);
        expect((err as OpenDataDemError).code).toBe(code);
      }
    };

    expectCode({ west: 7.0, south: 50.5, east: 7.0, north: 50.6 }, 'open_data_invalid_bbox');
    expectCode({ west: 7.0, south: 50.5, east: 7.0002, north: 50.5002 }, 'open_data_invalid_bbox');
    expectCode({ west: 7.0, south: 50.0, east: 7.5, north: 50.5 }, 'open_data_bbox_too_large');
    expectCode({ west: Number.NaN, south: 50.0, east: 7.1, north: 50.1 }, 'open_data_invalid_bbox');
  });

  it('generates OpenTopography Copernicus GLO-30 mirror tile names across all 4 hemispheres & crossings', () => {
    const ne = listCopernicusTiles({ west: 6.97, south: 50.50, east: 7.01, north: 50.53 });
    expect(ne.map((r) => r.tileId)).toEqual([
      'Copernicus_DSM_10_N50_00_E006_00_DEM',
      'Copernicus_DSM_10_N50_00_E007_00_DEM',
    ]);
    const nw = listCopernicusTiles({ west: -4.71, south: 50.67, east: -4.67, north: 50.70 });
    expect(nw[0]!.tileId).toBe('Copernicus_DSM_10_N50_00_W005_00_DEM');
    const sw = listCopernicusTiles({ west: -71.98, south: -13.55, east: -71.95, north: -13.52 });
    expect(sw[0]!.tileId).toBe('Copernicus_DSM_10_S14_00_W072_00_DEM');
    const se = listCopernicusTiles({ west: 150.30, south: -33.80, east: 150.33, north: -33.77 });
    expect(se[0]!.tileId).toBe('Copernicus_DSM_10_S34_00_E150_00_DEM');
    expect(buildCopernicusTileUrl(ne[0]!)).toBe(
      'https://opentopography.s3.sdsc.edu/raster/COP30/COP30_hh/Copernicus_DSM_10_N50_00_E006_00_DEM.tif',
    );
    expect(COPERNICUS_GLO30_BASE_URL).not.toContain('copernicus-dem-30m.s3');
  });
});

describe('AWS Terrarium PNG-DEM direct CORS fetcher (mocked HTTP)', () => {
  it('decodes real compressed PNG tiles (filters 0 & 1), mosaics multi-tile bbox, and preserves exact elevation', async () => {
    const bbox: GeoBbox = { west: 6.968, south: 50.506, east: 7.008, north: 50.531 };
    const zoom = 13;
    const plan = listTerrariumTiles(bbox, zoom);
    expect(plan.tiles.length).toBeGreaterThanOrEqual(2);

    const requestedUrls: string[] = [];
    const progressLog: Array<[number, number]> = [];
    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      expect(init?.mode).toBe('cors');
      expect(url.startsWith(`${AWS_TERRARIUM_BASE_URL}/${zoom}/`)).toBe(true);
      requestedUrls.push(url);
      const match = /\/(\d+)\/(\d+)\/(\d+)\.png$/.exec(url)!;
      const tx = Number(match[2]);
      const ty = Number(match[3]);
      const filter: 0 | 1 = (tx + ty) % 2 === 0 ? 0 : 1;
      const png = encodeTerrariumTilePng((px, py) => {
        const gx = (tx - plan.txMin) * 256 + px;
        const gy = (ty - plan.tyMin) * 256 + py;
        return 240.25 + gx * 0.15 + gy * 0.2;
      }, filter);
      return new Response(png, { status: 200, headers: { 'Content-Type': 'image/png' } });
    };

    expect(decodeTerrariumPixel(128, 0, 0)).toBe(0);
    expect(decodeTerrariumPixel(129, 44, 128)).toBeCloseTo(300.5, 5);

    const res = await fetchOnlineDem({
      source: 'terrarium',
      bbox,
      zoom,
      label: 'Ahr Valley Mock',
      fetchFn: mockFetch,
      onProgress: (p) => progressLog.push([p.completed, p.total]),
    });

    expect(requestedUrls.length).toBe(plan.tiles.length);
    expect(progressLog[progressLog.length - 1]).toEqual([plan.tiles.length, plan.tiles.length]);
    expect(res.tileCount).toBe(plan.tiles.length);
    expect(res.dem.sourceFormat).toBe('aws-terrarium');
    expect(res.dem.crs).toBe('EPSG:3857');
    expect(res.dem.width).toBeGreaterThan(100);
    expect(res.dem.height).toBeGreaterThan(100);
    expect(res.summary.minElevationM).toBeGreaterThan(240);
    expect(res.summary.maxElevationM).toBeGreaterThan(res.summary.minElevationM + 30);

    const midY = Math.floor(res.dem.height / 2);
    expect(res.dem.data[midY * res.dem.width + res.dem.width - 1]!).toBeGreaterThan(
      res.dem.data[midY * res.dem.width]!,
    );
  });

  it('surfaces typed errors on HTTP failures, invalid PNG bytes, and abort signal', async () => {
    const bbox: GeoBbox = { west: 6.98, south: 50.51, east: 7.00, north: 50.525 };

    await expect(
      fetchOnlineDem({
        source: 'terrarium',
        bbox,
        zoom: 12,
        fetchFn: async () => new Response('Unavailable', { status: 503 }),
      }),
    ).rejects.toMatchObject({ code: 'open_data_network_error' });

    await expect(
      fetchOnlineDem({
        source: 'terrarium',
        bbox,
        zoom: 12,
        fetchFn: async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }),
      }),
    ).rejects.toMatchObject({ code: 'open_data_decode_error' });

    await expect(decodePngToRgba(new Uint8Array(40).buffer)).rejects.toMatchObject({
      code: 'open_data_decode_error',
    });

    const ac = new AbortController();
    ac.abort();
    await expect(
      fetchOnlineDem({
        source: 'terrarium',
        bbox,
        zoom: 12,
        signal: ac.signal,
        fetchFn: async () => new Response('', { status: 200 }),
      }),
    ).rejects.toMatchObject({ code: 'open_data_network_error' });
  });
});

describe('Copernicus GLO-30 COG Range fetcher (mocked HTTP 206)', () => {
  it('reads COG windows via HTTP 206 Range requests and stitches across a 1-degree tile seam', async () => {
    const bbox: GeoBbox = { west: 6.96, south: 50.50, east: 7.04, north: 50.54 };
    const refs = listCopernicusTiles(bbox);
    expect(refs.length).toBe(2);

    const files = new Map<string, ArrayBuffer>([
      [`${COPERNICUS_GLO30_BASE_URL}/${refs[0]!.relativePath}`, buildSyntheticCogTile(6, 50, 100, 100)],
      [`${COPERNICUS_GLO30_BASE_URL}/${refs[1]!.relativePath}`, buildSyntheticCogTile(7, 50, 100, 100)],
    ]);
    const seenRanges: string[] = [];
    const mockFetch = buildRangeFetchMock(files, seenRanges);

    const res = await fetchOnlineDem({ source: 'copernicus-glo30', bbox, fetchFn: mockFetch });
    expect(seenRanges.length).toBeGreaterThan(0);
    expect(res.tileCount).toBe(2);
    expect(res.dem.sourceFormat).toBe('copernicus-glo30');
    expect(res.dem.crs).toBe('EPSG:4326');
    expect(res.dem.width).toBeGreaterThanOrEqual(6);
    expect(res.dem.height).toBeGreaterThanOrEqual(4);
    expect(res.summary.minElevationM).toBeGreaterThan(170);
    expect(res.summary.maxElevationM).toBeLessThan(240);

    const singleBbox: GeoBbox = { west: 6.90, south: 50.50, east: 6.95, north: 50.54 };
    const single = await fetchOnlineDem({ source: 'copernicus-glo30', bbox: singleBbox, fetchFn: mockFetch });
    expect(single.tileCount).toBe(1);
    expect(single.dem.crs).toBe('EPSG:4326');

    const emptyFetch = buildRangeFetchMock(new Map(), []);
    await expect(
      fetchOnlineDem({ source: 'copernicus-glo30', bbox: singleBbox, fetchFn: emptyFetch }),
    ).rejects.toMatchObject({ code: 'open_data_empty' });
  });
});

describe('Open-Data -> LiDAR Pipeline -> SimController SWE integration & EN/DE notices', () => {
  it('builds validated ScenarioFileV1 (provenance: open-data), conserves mass < 1e-6, and roundtrips JSON', async () => {
    const bbox: GeoBbox = { west: 6.98, south: 50.51, east: 7.00, north: 50.525 };
    const zoom = 12;
    const mockFetch: FetchLike = async () => {
      const png = encodeTerrariumTilePng((px, py) => {
        const dy = (py - 128) / 128;
        return 180 + (255 - px) * 0.25 + dy * dy * 18;
      });
      return new Response(png, { status: 200, headers: { 'Content-Type': 'image/png' } });
    };

    const built = await fetchOnlineDemScenario(
      { source: 'terrarium', bbox, zoom, label: 'Ahr Valley Online', fetchFn: mockFetch },
      { targetSize: 32, resampleMode: 'bilinear' },
    );

    expect(built.scenario.provenance?.source).toBe('open-data');
    expect(built.scenario.provenance?.crs).toBe('EPSG:3857');
    expect(built.scenario.id.startsWith('opendata-')).toBe(true);
    expect(built.scenario.grid.nx).toBe(32);
    expect(() => validateScenarioFileV1(built.scenario)).not.toThrow();
    expect(() => hydrateScenarioToArena(built.scenario)).not.toThrow();

    const decodedZ = decodeFloat32Base64(
      built.scenario.rasters.elevationB64,
      built.scenario.grid.nx * built.scenario.grid.ny,
    );
    for (let i = 0; i < decodedZ.length; i++) expect(Number.isFinite(decodedZ[i]!)).toBe(true);

    const { client } = createInProcessWorkerPair();
    const sceneManager = new SceneManager({ initialQuality: 'pi5', autoStartLoop: false });
    const controller = new SimController({ workerClient: client, renderer: sceneManager, initialQuality: 'pi5' });

    const loaded = controller.loadOpenDataDem(built.fetchMeta.dem, {
      name: 'Ahr Valley Online',
      targetSize: 32,
      resampleMode: 'bilinear',
    });
    expect(loaded).not.toBeNull();
    expect(controller.getState().activeScenario?.provenance?.source).toBe('open-data');
    expect(controller.getState().notice?.code).toBe('open_data_imported');

    const tEn = createTranslator('en');
    const tDe = createTranslator('de');
    expect(formatNoticeMessage(controller.getState().notice!, 'en', tEn)).toContain('Ahr Valley Online');
    expect(formatNoticeMessage(controller.getState().notice!, 'de', tDe)).toContain('Online-Gelände');

    for (let i = 0; i < 10; i++) controller.stepOnce(2.0);
    const st = controller.getState();
    expect(st.telemetry!.simTimeSec).toBeGreaterThan(0);
    expect(st.telemetry!.massBalance.relativeError).toBeLessThan(1e-6);

    const exported = controller.exportScenarioJson(false);
    expect(exported).not.toBeNull();
    expect(exported!.scenario.provenance?.source).toBe('open-data');
    const reopened = controller.importScenarioJson(exported!.json);
    expect(reopened?.provenance?.source).toBe('open-data');

    for (const code of [
      'open_data_invalid_bbox',
      'open_data_bbox_too_large',
      'open_data_network_error',
      'open_data_empty',
      'open_data_decode_error',
    ] as const) {
      controller.reportLidarImportError(new OpenDataDemError(code, `mock ${code}`));
      const notice = controller.getState().notice!;
      expect(notice.code).toBe(code);
      expect(formatNoticeMessage(notice, 'en', tEn).length).toBeGreaterThan(15);
      expect(formatNoticeMessage(notice, 'de', tDe).length).toBeGreaterThan(15);
    }

    controller.dispose();
  });
});
