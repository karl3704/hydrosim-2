import { describe, expect, it } from 'vitest';
import { SOIL_MATERIAL_IDS } from '../../src/core/state/soilProfiles';
import { en } from '../../src/i18n/en';
import { de } from '../../src/i18n/de';
import { createTranslator } from '../../src/i18n/i18n';
import { type RawDemGrid } from '../../src/io/lidarDem';
import {
  buildEnrichedOpenDataScenario,
  buildRegionalSoilEnrichment,
  buildSoilColumnFromSamples,
  buildSoilGridsUrl,
  classifyUsdaTexture,
  createOpenDataPostProcessor,
  fetchSoilGridsProfile,
  fitSoilColumnToLayers,
  getRegionalSoilColumn,
  parseSoilGridsResponse,
  REGIONAL_SOIL_PROFILE_IDS,
  resolveSoilEnrichment,
  SoilGridsError,
  suggestRegionalSoilProfile,
  type FetchLike,
  type SoilGridsFailureReason,
} from '../../src/io/openData/demFetcher';
import { deserializeScenario, serializeScenario, validateScenarioFileV1 } from '../../src/io/scenarioCodec';
import { SceneManager } from '../../src/renderer/sceneManager';
import { SimController } from '../../src/ui/simController';
import { createInProcessWorkerPair } from './openDataTestHelpers';

const SMALL_BBOX = { west: 6.980, south: 50.510, east: 7.001, north: 50.5235 };

/** Builds a SoilGrids `properties/query` payload in mapped units (g/kg × 10 → d_factor 10). */
function soilGridsPayload(rows: ReadonlyArray<readonly [number, number, number, number | null]>) {
  const labels = [[0, 5], [5, 15], [15, 30], [30, 60], [60, 100], [100, 200]] as const;
  const layer = (name: string, col: number) => ({
    name,
    unit_measure: { d_factor: 10, mapped_units: name === 'soc' ? 'dg/kg' : 'g/kg', target_units: name === 'soc' ? 'g/kg' : '%' },
    depths: labels.map(([top, bottom], i) => {
      const v = rows[Math.min(i, rows.length - 1)]![col];
      return { label: `${top}-${bottom}cm`, range: { top_depth: top, bottom_depth: bottom, unit_depth: 'cm' }, values: { mean: v === null ? null : v! * 10 } };
    }),
  });
  return { type: 'Feature', geometry: { type: 'Point', coordinates: [6.99, 50.52] }, properties: { layers: [layer('sand', 0), layer('silt', 1), layer('clay', 2), layer('soc', 3)] } };
}

/** SoilGrids masks water, sealed town centres and rock with `mean: null` in every depth. */
function nullPayload() {
  const p = soilGridsPayload([[1, 1, 1, 1]]);
  return { properties: { layers: p.properties.layers.map((l) => ({ ...l, depths: l.depths.map((d) => ({ ...d, values: { mean: null } })) })) } };
}

/** Counting mock fetch returning one fixed response (or throwing). */
function mockFetch(respond: (url: string, init?: RequestInit) => Promise<Response>) {
  const calls: string[] = [];
  const fetchFn: FetchLike = async (input, init) => { calls.push(String(input)); return respond(String(input), init); };
  return { fetchFn, calls };
}

function createFlatValleyDem(width = 48, height = 48): RawDemGrid {
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data[y * width + x] = Math.fround(200 + 0.02 * (x - 24) ** 2 + 0.1 * (height - y));
  return { width, height, cellSizeX: 25, cellSizeY: 25, data, noDataValue: null, crs: 'EPSG:3857', sourceFormat: 'aws-terrarium' };
}

describe('Session 24: ISRIC SoilGrids enrichment & manual soil overrides', () => {
  it('classifies USDA textures and maps them onto the hydraulic soil library', () => {
    expect(classifyUsdaTexture(92, 5, 3)).toBe('sand');
    expect(classifyUsdaTexture(82, 12, 6)).toBe('loamy_sand');
    expect(classifyUsdaTexture(65, 25, 10)).toBe('sandy_loam');
    expect(classifyUsdaTexture(40, 40, 20)).toBe('loam');
    expect(classifyUsdaTexture(20, 65, 15)).toBe('silt_loam');
    expect(classifyUsdaTexture(5, 88, 7)).toBe('silt');
    expect(classifyUsdaTexture(32, 34, 34)).toBe('clay_loam');
    expect(classifyUsdaTexture(10, 55, 35)).toBe('silty_clay_loam');
    expect(classifyUsdaTexture(20, 20, 60)).toBe('clay');
    // Fractions are renormalized (SoilGrids sums are rarely exactly 100 %).
    expect(classifyUsdaTexture(46, 46, 23)).toBe(classifyUsdaTexture(40, 40, 20));

    const base = getRegionalSoilColumn('alluvialValley');
    const column = buildSoilColumnFromSamples([
      { topCm: 0, bottomCm: 30, sandPct: 20, siltPct: 65, clayPct: 15, socGPerKg: 20 },
      { topCm: 30, bottomCm: 100, sandPct: 32, siltPct: 34, clayPct: 34, socGPerKg: 5 },
      { topCm: 100, bottomCm: 200, sandPct: 20, siltPct: 20, clayPct: 60, socGPerKg: 2 },
    ], base);
    // Layers 0.00–0.25 / 0.25–0.70 / 0.70–1.50 / 1.50–3.00 m overlay SoilGrids; deeper layers stay regional rock.
    expect(column.map((l) => l.materialId)).toEqual([
      SOIL_MATERIAL_IDS.SILT_LOAM, SOIL_MATERIAL_IDS.CLAY_LOAM, SOIL_MATERIAL_IDS.CLAY,
      SOIL_MATERIAL_IDS.CLAY, SOIL_MATERIAL_IDS.FRACTURED_ROCK, SOIL_MATERIAL_IDS.BEDROCK,
    ]);
    expect(column.map((l) => l.thicknessM)).toEqual(base.map((l) => l.thicknessM));
    const peat = buildSoilColumnFromSamples([{ topCm: 0, bottomCm: 200, sandPct: 30, siltPct: 50, clayPct: 20, socGPerKg: 250 }], base);
    expect(peat[0]!.materialId).toBe(SOIL_MATERIAL_IDS.PEAT);

    expect(fitSoilColumnToLayers(base, 5)).toHaveLength(5);
    const ten = fitSoilColumnToLayers(base, 10);
    expect(ten).toHaveLength(10);
    expect(ten[9]!.materialId).toBe(SOIL_MATERIAL_IDS.BEDROCK);
    expect(suggestRegionalSoilProfile({ minElevationM: 1500, maxElevationM: 2400 })).toBe('alpineThin');
    expect(suggestRegionalSoilProfile({ minElevationM: 180, maxElevationM: 320 })).toBe('alluvialValley');
    for (const id of REGIONAL_SOIL_PROFILE_IDS) expect(getRegionalSoilColumn(id)).toHaveLength(6);
  });

  it('queries SoilGrids once with a key-free point URL and parses d_factor units', async () => {
    const url = buildSoilGridsUrl(50.5168, 6.9905);
    expect(url.startsWith('https://rest.isric.org/soilgrids/v2.0/properties/query?')).toBe(true);
    expect(url).toContain('lon=6.99050');
    expect(url).toContain('lat=50.51680');
    for (const p of ['sand', 'silt', 'clay', 'soc']) expect(url).toContain(`property=${p}`);
    expect(url).toContain('depth=100-200cm');
    expect(url).toContain('value=mean');
    expect(() => buildSoilGridsUrl(95, 0)).toThrow(RangeError);

    const { fetchFn, calls } = mockFetch(async () => new Response(JSON.stringify(soilGridsPayload([
      [18, 66, 16, 25], [20, 62, 18, 12], [30, 36, 34, 6],
    ])), { status: 200 }));
    const profile = await fetchSoilGridsProfile({ latitude: 50.5168, longitude: 6.9905, fetchFn });
    expect(calls).toHaveLength(1);
    expect(profile.samples).toHaveLength(6);
    expect(profile.samples[0]).toMatchObject({ topCm: 0, bottomCm: 5, sandPct: 18, siltPct: 66, clayPct: 16, socGPerKg: 25 });

    const res = await resolveSoilEnrichment({ latitude: 50.5168, longitude: 6.9905, fetchFn, regionalProfileId: 'alluvialValley' });
    expect(res.source).toBe('soilgrids');
    expect(res.fallbackReason).toBeUndefined();
    expect(res.column[0]!.materialId).toBe(SOIL_MATERIAL_IDS.SILT_LOAM);
    expect(res.column[5]!.materialId).toBe(SOIL_MATERIAL_IDS.BEDROCK);
  });

  it('falls back cleanly to the regional profile on 503, 429, CORS, null data, bad JSON and timeout — without retry loops', async () => {
    const cases: Array<[SoilGridsFailureReason, () => Promise<Response>]> = [
      ['unavailable', async () => new Response('Service Unavailable', { status: 503 })],
      ['rate_limited', async () => new Response('Too Many Requests', { status: 429 })],
      ['network', async () => { throw new TypeError('Failed to fetch'); }],
      ['no_data', async () => new Response(JSON.stringify(nullPayload()), { status: 200 })],
      ['decode', async () => new Response('<html>gateway</html>', { status: 200 })],
    ];
    for (const [reason, respond] of cases) {
      const { fetchFn, calls } = mockFetch(respond);
      const res = await resolveSoilEnrichment({ latitude: 47.3, longitude: 11.2, fetchFn, regionalProfileId: 'alpineThin' });
      expect(res.source, reason).toBe('regional');
      expect(res.fallbackReason, reason).toBe(reason);
      expect(res.column, reason).toEqual(getRegionalSoilColumn('alpineThin'));
      expect(calls, reason).toHaveLength(1);
    }

    const hanging: FetchLike = (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
    const timedOut = await resolveSoilEnrichment({ latitude: 47.3, longitude: 11.2, fetchFn: hanging, timeoutMs: 15, regionalProfileId: 'alluvialValley' });
    expect(timedOut.fallbackReason).toBe('unavailable');

    const ac = new AbortController();
    const pending = resolveSoilEnrichment({ latitude: 47.3, longitude: 11.2, fetchFn: hanging, signal: ac.signal, regionalProfileId: 'alluvialValley' });
    ac.abort();
    await expect(pending).rejects.toBeInstanceOf(SoilGridsError);
    expect(() => parseSoilGridsResponse({ nope: true })).toThrow(SoilGridsError);
  });

  it('applies the (manually overridden) soil column and per-layer provenance into a valid ScenarioFileV1', () => {
    const dem = createFlatValleyDem();
    const base = buildRegionalSoilEnrichment('clayHillslope', 'unavailable');
    const overridden = { ...base, column: base.column.map((l, i) => (i === 0 ? { ...l, materialId: SOIL_MATERIAL_IDS.SANDY_LOAM } : l)) };
    const built = buildEnrichedOpenDataScenario(dem, SMALL_BBOX, { targetSize: 32, nLayers: 8, name: 'Soil Override' }, {
      soil: overridden, soilManuallyEdited: true, demSource: 'terrarium',
    });
    const sc = built.scenario;
    expect(sc.grid.nLayers).toBe(8);
    expect(sc.soilTemplates).toHaveLength(8);
    expect(sc.soilTemplates[0]!.materialId).toBe(SOIL_MATERIAL_IDS.SANDY_LOAM);
    expect(sc.soilTemplates[1]!.materialId).toBe(SOIL_MATERIAL_IDS.CLAY_LOAM);
    expect(sc.soilTemplates[7]!.materialId).toBe(SOIL_MATERIAL_IDS.BEDROCK);
    expect(sc.provenance).toMatchObject({
      source: 'open-data', manualEditsApplied: false,
      layerSources: { elevation: 'terrarium', landuse: 'slope-default', soil: 'manual', rainfall: 'default-storm' },
    });
    const roundtrip = deserializeScenario(serializeScenario(sc, false));
    expect(roundtrip.provenance?.layerSources?.soil).toBe('manual');
    expect(() => validateScenarioFileV1({ ...sc, provenance: { ...sc.provenance!, layerSources: { soil: 'guess' } } } as never)).toThrow(RangeError);
    expect(() => validateScenarioFileV1({ ...sc, provenance: { ...sc.provenance!, layerSources: { color: 'osm' } } } as never)).toThrow(RangeError);

    // Without manual edits the regional source is recorded honestly; without any enrichment the hook is a no-op.
    const plain = buildEnrichedOpenDataScenario(dem, SMALL_BBOX, { targetSize: 32 }, { soil: base, demSource: 'copernicus-glo30' });
    expect(plain.scenario.provenance?.layerSources).toMatchObject({ elevation: 'copernicus-glo30', soil: 'regional' });
    expect(createOpenDataPostProcessor(dem, SMALL_BBOX, {})).toBeUndefined();
  });

  it('runs the SoilGrids-enriched import end-to-end in SimController with < 1e-6 mass error and keeps provenance on export', async () => {
    const dem = createFlatValleyDem();
    const { fetchFn } = mockFetch(async () => new Response(JSON.stringify(soilGridsPayload([[70, 20, 10, 8], [65, 22, 13, 5], [40, 40, 20, 3]])), { status: 200 }));
    const soil = await resolveSoilEnrichment({ latitude: 50.517, longitude: 6.99, fetchFn, regionalProfileId: 'sandyLowland' });
    expect(soil.source).toBe('soilgrids');
    const postProcessScenario = createOpenDataPostProcessor(dem, SMALL_BBOX, { soil, demSource: 'terrarium' });

    const { client, runtime } = createInProcessWorkerPair();
    const renderer = new SceneManager({ initialQuality: 'pi5', autoStartLoop: false });
    const controller = new SimController({ workerClient: client, renderer, initialQuality: 'pi5' });
    try {
      const loaded = controller.loadOpenDataDem(dem, { targetSize: 32, name: 'SoilGrids Valley', postProcessScenario });
      expect(loaded).not.toBeNull();
      expect(loaded!.scenario.soilTemplates[0]!.materialId).toBe(SOIL_MATERIAL_IDS.SANDY_LOAM);
      for (let i = 0; i < 6; i++) controller.stepOnce(2);
      const state = controller.getState();
      expect(state.telemetry!.massBalance.relativeError).toBeLessThan(1e-6);
      const exported = controller.exportScenarioJson(false);
      expect(exported!.scenario.provenance?.layerSources?.soil).toBe('soilgrids');
      expect(exported!.scenario.soilTemplates[0]!.materialId).toBe(SOIL_MATERIAL_IDS.SANDY_LOAM);
    } finally {
      controller.dispose();
      runtime.dispose();
    }
  });

  it('ships EN/DE parity for every soil fallback reason and regional profile', () => {
    const reasons: SoilGridsFailureReason[] = ['unavailable', 'rate_limited', 'network', 'no_data', 'decode', 'cancelled'];
    const keys = [
      ...reasons.map((r) => `panel.openData.soilFallback.${r}`),
      ...REGIONAL_SOIL_PROFILE_IDS.map((id) => `panel.openData.soilRegion.${id}`),
    ];
    for (const k of keys) {
      expect(en[k as keyof typeof en], k).toBeTruthy();
      expect(de[k as keyof typeof de], k).toBeTruthy();
    }
    const tDe = createTranslator('de');
    expect(tDe('panel.openData.soilFallback.unavailable', { region: 'Flusstal' })).toContain('„Flusstal“');
    expect(createTranslator('en')('panel.openData.soilDepthRange', { from: '0', to: '0.25' })).toBe('0–0.25 m');
  });
});
