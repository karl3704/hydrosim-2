import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createTranslator } from '../../src/i18n/i18n';
import { en } from '../../src/i18n/en';
import { de } from '../../src/i18n/de';
import {
  buildLubwIdentifyUrl, buildNldiBasinUrl, buildNldiPositionUrl, fetchLubwBasins, fetchNldiBasin,
  officialRegionFor, OfficialCatchmentError, ringsFromGeoJson,
} from '../../src/io/openData/officialCatchments';
import {
  basinFitsComputed, cellToLonLat, keepMainRegion, maskToLabels, labelOfficialParts, officialBasinMask, rasterizeLonLatRings, snapToOfficialParts,
} from '../../src/io/openData/officialCatchmentMask';
import { projectLonLatToGrid } from '../../src/io/openData/osmGeometry';
import { buildFlowGrid } from '../../src/io/openData/catchmentDelineation';
import { CatchmentOptions } from '../../src/ui/panels/CatchmentOptions';
import { type OpenDataCatchmentState } from '../../src/ui/panels/useOpenDataCatchment';
import { type OfficialCatchmentView } from '../../src/ui/panels/useOfficialCatchment';
import { DisabledReason, gatedButtonProps } from '../../src/ui/DisabledReason';
import { MapActionRow } from '../../src/ui/panels/MapActionRow';
import { matchesAdvanceRule } from '../../src/ui/tutorial/tutorialState';
import { getStepsForModule } from '../../src/ui/tutorial/tutorialSteps';
import { TUTORIAL_ANCHOR_LOCATIONS } from '../../src/ui/tutorial/tutorialTypes';
import { computeTutorialCardPosition } from '../../src/ui/tutorial/tutorialLayout';

const BOX = { west: 8.0, south: 48.0, east: 8.1, north: 48.1 };
const square = (w: number, s: number, e: number, n: number): [number, number][] => [[w, s], [e, s], [e, n], [w, n], [w, s]];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('Session 26 — official catchment services (mocked HTTP, zero live network)', () => {
  it('picks the service by place: Baden-Württemberg, conterminous USA, otherwise none', () => {
    expect(officialRegionFor({ west: 7.95, south: 48.03, east: 8.2, north: 48.17 })).toBe('bw');
    expect(officialRegionFor({ west: -105.35, south: 39.98, east: -105.2, north: 40.06 })).toBe('usa');
    expect(officialRegionFor({ west: 6.95, south: 50.5, east: 7.1, north: 50.56 })).toBeNull(); // Ahr (Rhineland-Palatinate)
    expect(officialRegionFor({ west: -3.0, south: 51.0, east: -2.9, north: 51.1 })).toBeNull();
  });

  it('builds the live-verified request URLs', () => {
    expect(buildNldiPositionUrl(-105.27, 40.015)).toBe(
      'https://api.water.usgs.gov/nldi/linked-data/comid/position?f=json&coords=POINT(-105.27%2040.015)');
    expect(buildNldiBasinUrl('2889696')).toContain('/comid/2889696/basin?f=json&simplified=false&splitCatchment=false');
    const lubw = buildLubwIdentifyUrl(BOX);
    expect(lubw).toContain('/GDI/INSPIRE_Gewaessernetz/MapServer/identify?');
    expect(lubw).toContain('layers=all:7');
    expect(lubw).toContain('geometry=8,48,8.1,48.1');
    expect(lubw).toContain('returnGeometry=true');
  });

  it('NLDI: position → basin polygon in exactly two requests; typed errors otherwise', async () => {
    const urls: string[] = [];
    const fetchFn = async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input); urls.push(url);
      if (url.includes('/position')) return jsonResponse({ features: [{ properties: { identifier: '2889696' } }] });
      return jsonResponse({ features: [{ geometry: { type: 'MultiPolygon', coordinates: [[square(8.02, 48.02, 8.06, 48.08)]] } }] });
    };
    const part = await fetchNldiBasin(8.04, 48.05, { fetchFn });
    expect(urls).toHaveLength(2);
    expect(part.rings).toHaveLength(1);

    const noSegment = async (): Promise<Response> => jsonResponse({ features: [] });
    await expect(fetchNldiBasin(0, 0, { fetchFn: noSegment })).rejects.toMatchObject({ reason: 'no_data' });
    const down = async (): Promise<Response> => jsonResponse({}, 503);
    await expect(fetchNldiBasin(0, 0, { fetchFn: down })).rejects.toBeInstanceOf(OfficialCatchmentError);
    const offline = async (): Promise<Response> => { throw new TypeError('Failed to fetch'); };
    await expect(fetchNldiBasin(0, 0, { fetchFn: offline })).rejects.toMatchObject({ reason: 'network' });
    const ac = new AbortController(); ac.abort();
    await expect(fetchNldiBasin(0, 0, { fetchFn, signal: ac.signal })).rejects.toMatchObject({ reason: 'cancelled' });
  });

  it('LUBW: parses identify rings, skips broken features, flags empty areas', async () => {
    const fetchFn = async (): Promise<Response> => jsonResponse({ results: [
      { attributes: { GEOGRAPHICALNAME: 'Elz uh. Wilde Gutach' }, geometry: { rings: [square(8.0, 48.0, 8.05, 48.1)] } },
      { attributes: { GEOGRAPHICALNAME: 'broken' }, geometry: { rings: [[[999, 0], [1, 1], [2, 2]]] } },
      { attributes: {}, geometry: null },
      { attributes: { GEOGRAPHICALNAME: 'Wilde Gutach' }, geometry: { rings: [square(8.05, 48.0, 8.1, 48.1)] } },
    ] });
    const res = await fetchLubwBasins(BOX, { fetchFn });
    expect(res.parts.map((p) => p.name)).toEqual(['Elz uh. Wilde Gutach', 'Wilde Gutach']);
    expect(res.truncated).toBe(false);
    const empty = async (): Promise<Response> => jsonResponse({ results: [] });
    await expect(fetchLubwBasins(BOX, { fetchFn: empty })).rejects.toMatchObject({ reason: 'no_data' });
    const bad = async (): Promise<Response> => new Response('<html>', { status: 200 });
    await expect(fetchLubwBasins(BOX, { fetchFn: bad })).rejects.toMatchObject({ reason: 'decode' });
    expect(ringsFromGeoJson({ type: 'Point', coordinates: [0, 0] })).toEqual([]);
  });
});

describe('Session 26 — official polygons on the import grid', () => {
  const nx = 40; const ny = 40;

  it('rasterizes rings with holes (even-odd) and inverts the projection per cell', () => {
    const outer = square(8.0, 48.0, 8.1, 48.1);
    const hole = square(8.04, 48.04, 8.06, 48.06);
    const m = rasterizeLonLatRings([outer, hole], BOX, nx, ny);
    expect(m[20 * nx + 20]).toBe(0); // centre = hole
    expect(m[2 * nx + 2]).toBe(1);
    let inside = 0; for (const v of m) inside += v;
    expect(inside).toBe(nx * ny - 8 * 8);
    const [lon, lat] = cellToLonLat(5 * nx + 7, BOX, nx, ny);
    const [gx, gy] = projectLonLatToGrid([lon, lat], BOX, nx, ny);
    expect(gx).toBeCloseTo(7.5, 9); expect(gy).toBeCloseTo(5.5, 9);
  });

  it('BW: snaps the computed catchment to official parts that lie mostly inside', () => {
    const parts = [
      { name: 'west', rings: [square(8.0, 48.0, 8.05, 48.1)] },
      { name: 'east', rings: [square(8.05, 48.0, 8.1, 48.1)] },
    ];
    const labels = labelOfficialParts(parts, BOX, nx, ny);
    expect(labels.count).toBe(2);
    expect(labels.sizes[0]! + labels.sizes[1]!).toBe(nx * ny);
    const computed = new Uint8Array(nx * ny);
    for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) if (x < 18 || (x < 22 && y < 10)) computed[y * nx + x] = 1;
    const outlet = 30 * nx + 10; // inside the west part
    const snapped = snapToOfficialParts(computed, labels, nx, ny, outlet)!;
    expect(snapped.partCount).toBe(1);
    expect(snapped.mask[5 * nx + 19]).toBe(1); // west part completed
    expect(snapped.mask[5 * nx + 21]).toBe(0); // east part (10 % inside) left out
    const tiny = new Uint8Array(nx * ny); tiny[0] = 1;
    expect(snapToOfficialParts(tiny, labels, nx, ny, 0)).toBeNull(); // smaller than one part → caller keeps the computed one
    // Live Elztal case: the snapped parts would not hold the clicked outlet → rejected, computed boundary stays.
    expect(snapToOfficialParts(computed, labels, nx, ny, 5 * nx + 30)).toBeNull();
  });

  it('USA: keeps the basin region that overlaps the computed catchment (no islands)', () => {
    const basin = { name: 'NHDPlus 1', rings: [square(8.0, 48.0, 8.02, 48.02), square(8.06, 48.06, 8.1, 48.1)] };
    const computed = new Uint8Array(nx * ny);
    computed[35 * nx + 3] = 1; // south-west corner (row 35 = south)
    const m = officialBasinMask(basin, BOX, nx, ny, computed);
    expect(m[38 * nx + 2]).toBe(1);
    expect(m[2 * nx + 38]).toBe(0);
    // Live Boulder case: a 2.2 km² tributary got the 44 km² basin of the next official river → rejected.
    const small = new Uint8Array(nx * ny); for (let i = 0; i < 50; i++) small[i] = 1;
    const big = new Uint8Array(nx * ny).fill(1);
    expect(basinFitsComputed(big, small)).toBe(false);
    expect(basinFitsComputed(small, small)).toBe(true);
    expect(basinFitsComputed(small, new Uint8Array(nx * ny))).toBe(false);
    const outline = maskToLabels(small);
    expect(outline.count).toBe(1); expect(outline.sizes[0]).toBe(50); expect(outline.labels[60]).toBe(-1);
    const plain = keepMainRegion(rasterizeLonLatRings(basin.rings, BOX, nx, ny), nx, ny, null);
    expect(plain[2 * nx + 38]).toBe(1); // without a preference the larger (north-east) region wins
  });
});

const VIEW_OFF: OfficialCatchmentView = { region: null, on: false, status: 'idle', failure: null, partCount: 0, truncated: false };

function catchmentState(official: OfficialCatchmentView, withMask: boolean): OpenDataCatchmentState {
  const g = buildFlowGrid(new Float32Array(32 * 32).map((_, i) => (i % 32) * 0.1 + Math.floor(i / 32) * 0.01), 32, 32);
  return {
    flow: g, computing: false, mask: withMask ? new Uint8Array(32 * 32).fill(1) : null, outlet: null, cellAreaKm2: 0.01,
    tool: 'outlet', subOn: false, thresholdKm2: 0.1, partition: null, problem: null, notTouching: false,
    official, setOfficialOn: () => {}, setTool: () => {}, setSubOn: () => {}, setThresholdKm2: () => {},
    pointAt: () => {}, clear: () => {}, wrap: (b) => b,
  };
}

describe('Session 26 — UI: official switch, "why is this greyed out?", tutorial module 6', () => {
  it('shows a real official-boundary switch with plain status text in BW and the USA (EN/DE)', () => {
    for (const locale of ['en', 'de'] as const) {
      const t = createTranslator(locale);
      const bw = renderToStaticMarkup(createElement(CatchmentOptions, { t, locale,
        state: catchmentState({ ...VIEW_OFF, region: 'bw', on: true, status: 'ready', partCount: 7 }, true) }));
      expect(bw).toContain(locale === 'en' ? 'Official boundaries (LUBW)' : 'Amtliche Grenzen (LUBW)');
      expect(bw).toContain(locale === 'en' ? 'follows 7 official LUBW' : 'folgt 7 amtlichen LUBW');
      expect(bw).not.toMatch(/<input type="checkbox" disabled=""/);
      const usa = renderToStaticMarkup(createElement(CatchmentOptions, { t, locale,
        state: catchmentState({ ...VIEW_OFF, region: 'usa', on: true, status: 'idle' }, false) }));
      expect(usa).toContain(t('panel.catchment.official.needOutlet'));
      const failed = renderToStaticMarkup(createElement(CatchmentOptions, { t, locale,
        state: catchmentState({ ...VIEW_OFF, region: 'usa', on: true, status: 'failed', failure: 'network' }, true) }));
      expect(failed).toContain(t('panel.catchment.official.failed'));
      expect(failed).toContain(t('panel.catchment.uncertain')); // calculated boundary → uncertainty note stays
    }
  });

  it('every greyed-out button can say why: visible line, tooltip and aria link', () => {
    const t = createTranslator('de');
    const props = gatedButtonProps('why-x', t('why.pickOutlet'));
    expect(props).toMatchObject({ disabled: true, title: t('why.pickOutlet'), 'aria-describedby': 'why-x' });
    expect(gatedButtonProps('why-x', null)).toMatchObject({ disabled: false, title: undefined });
    expect(gatedButtonProps('why-x', null, true).disabled).toBe(true);
    const line = renderToStaticMarkup(createElement(DisabledReason, { id: 'why-x', reason: t('why.pickOutlet') }));
    expect(line).toContain('id="why-x"');
    expect(line).toContain('Klicke oben in der Vorschau');
    expect(renderToStaticMarkup(createElement(DisabledReason, { id: 'why-x', reason: null }))).toBe('');
    const row = renderToStaticMarkup(createElement(MapActionRow, { findId: 'saveFile', icon: null, label: 'Save', hint: 'hint',
      disabled: true, disabledReason: t('why.loadMapFirst'), onClick: () => {} }));
    expect(row).toContain(t('why.loadMapFirst'));
    expect(row).not.toContain('>hint<');
    for (const key of Object.keys(en).filter((k) => k.startsWith('why.') || k.startsWith('panel.catchment.official'))) {
      expect((de as Record<string, string>)[key], key).toBeTruthy();
      expect((de as Record<string, string>)[key]).not.toBe((en as Record<string, string>)[key]);
    }
  });

  it('module 6 walks through the dialog stages and places the card beside the dialog', () => {
    const steps = getStepsForModule('catchment');
    expect(steps.map((s) => s.anchor)).toEqual([
      'map-catchment', 'opendata-fetch', 'catchment-pad', 'catchment-options', 'river-inflow', 'opendata-load', 'play', 'hydrograph',
    ]);
    expect(matchesAdvanceRule(steps[1]!.advanceOn, { type: 'opendata', stage: 'terrain_ready' })).toBe(true);
    expect(matchesAdvanceRule(steps[1]!.advanceOn, { type: 'opendata', stage: 'dialog_open' })).toBe(false);
    expect(matchesAdvanceRule(steps[5]!.advanceOn, { type: 'opendata', stage: 'imported' })).toBe(true);
    expect(TUTORIAL_ANCHOR_LOCATIONS['catchment-pad'].region).toBe('dialog');
    const dialog = { left: 363, top: 20, width: 640, height: 720 };
    const pos = computeTutorialCardPosition('catchment-pad', { left: 400, top: 200, width: 440, height: 250 }, 1366, 768, dialog);
    expect(pos.left).toBeGreaterThanOrEqual(dialog.left + dialog.width);
  });
});
