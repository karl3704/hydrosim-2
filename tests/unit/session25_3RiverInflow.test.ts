import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { deRiver } from '../../src/i18n/deRiver';
import { enRiver } from '../../src/i18n/enRiver';
import { createTranslator } from '../../src/i18n/i18n';
import { HELP_ENTRIES } from '../../src/ui/help/helpEntries';
import { fmtQ, RiverInflowPanel } from '../../src/ui/panels/RiverInflowPanel';
import { parseDischarge, type RiverInflowState } from '../../src/ui/panels/useRiverInflow';
import { compileBoundaries } from '../../src/core/hydro/boundaries';
import { createGridConfig } from '../../src/core/state/arena';
import { buildFlowGrid } from '../../src/io/openData/catchmentDelineation';
import {
  applyRiverBoundaries, buildRiverBoundarySpecs, inflowSeriesFor, isLargeRiver, ratingStageSeries, sumSeries,
  type PlannedInflow,
} from '../../src/io/openData/riverBoundaries';
import { findEdgeCrossings, placeOnEdge } from '../../src/io/openData/riverEntries';
import { recomputeEstimatedBoundaries } from '../../src/io/openData/riverRecompute';
import {
  curveNumber, estimateInflowHydrograph, estimateLagHours, manualInflowSeries, scsRunoffDepthMm,
} from '../../src/io/openData/scsRunoff';
import { buildUpstreamDem, expandBbox } from '../../src/io/openData/upstreamDem';
import { findWallEntries } from '../../src/io/openData/wallEntries';
import { encodeScenarioDomain } from '../../src/io/scenarioDomain';
import { deserializeScenario, serializeScenario } from '../../src/io/scenarioCodec';
import { buildBlankScenario } from '../../src/presets/blankScenario';
import { routeWorkerCommand, type WorkerCommandRouterHost } from '../../src/worker/workerCommandRouter';

const STORM = { segments: [{ durationSec: 3600, intensityMmPerHr: 40, tempC: 15 }, { durationSec: 3600, intensityMmPerHr: 0, tempC: 15 }] };

/** Valley along row `vy` falling to the east; the hillsides drain straight into it. */
function valley(nx: number, ny: number, vy: number): Float32Array {
  const z = new Float32Array(nx * ny);
  for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) z[y * nx + x] = 200 - 0.5 * x + 2 * Math.abs(y - vy);
  return z;
}

describe('Session 25.3 (a): SCS curve number + unit hydrograph', () => {
  it('uses the TR-55 runoff equation and AMC I/III conversions', () => {
    expect(scsRunoffDepthMm(100, 80)).toBeCloseTo(50.5, 1);
    expect(scsRunoffDepthMm(10, 80)).toBe(0); // below the initial abstraction
    const cn = curveNumber('B', 'mixed');
    expect(curveNumber('B', 'mixed', 'dry')).toBeLessThan(cn);
    expect(curveNumber('B', 'mixed', 'wet')).toBeGreaterThan(cn);
    expect(curveNumber('D', 'town')).toBeGreaterThan(curveNumber('A', 'forest'));
  });

  it('routes exactly the runoff volume and lags larger basins more', () => {
    const est = estimateInflowHydrograph({ areaKm2: 40, reliefM: 300, cn: 80, storm: STORM, baseflowM3sPerKm2: 0 });
    let vol = 0;
    for (let i = 1; i < est.series.length; i++) {
      const a = est.series[i - 1]!; const b = est.series[i]!;
      vol += 0.5 * (a.value + b.value) * (b.tSec - a.tSec);
    }
    expect(est.runoffDepthMm).toBeCloseTo(scsRunoffDepthMm(40, 80), 6);
    expect(vol / est.runoffVolumeM3).toBeGreaterThan(0.98);
    expect(vol / est.runoffVolumeM3).toBeLessThan(1.02);
    expect(est.peakTimeSec).toBeGreaterThan(0);
    expect(estimateLagHours(400, 300)).toBeGreaterThan(estimateLagHours(4, 300));
    expect(est.series.length).toBeLessThanOrEqual(400);
  });

  it('manual peaks scale the shape (or give a steady flow without one)', () => {
    const est = estimateInflowHydrograph({ areaKm2: 10, reliefM: 200, cn: 75, storm: STORM });
    const m = manualInflowSeries(20, est);
    expect(Math.max(...m.map((p) => p.value))).toBeCloseTo(20, 1);
    expect(manualInflowSeries(150, null)).toEqual([{ tSec: 0, value: 150 }]);
  });

  it('asks for a discharge for very large rivers instead of guessing', () => {
    const big: PlannedInflow = { id: 'r', target: { kind: 'edge', segment: { side: 'W', rangeStart: 0, rangeEnd: 2, cell: 0 } }, areaKm2: 2400, reliefM: 800, reachesEdge: false };
    expect(isLargeRiver(big)).toBe(true);
    expect(isLargeRiver({ areaKm2: 20, reachesEdge: true })).toBe(true);
    expect(inflowSeriesFor(big, 75, STORM, null)).toBeNull();
    expect(inflowSeriesFor(big, 75, STORM, 300)).toEqual([{ tSec: 0, value: 300 }]);
  });
});

describe('Session 25.3 (b): where rivers enter and leave', () => {
  it('finds the river entering the map on the coarse overview and places it on the fine edge', () => {
    const bbox = { west: 10, east: 10.4, south: 50, north: 50.25 };
    const up = buildUpstreamDem(valley(80, 80, 40), 80, 80, bbox, 10, 'standard');
    const map = { west: 10.15, east: 10.25, south: 50.08, north: 50.17 };
    const crossings = findEdgeCrossings(up, map, 1);
    expect(crossings.length).toBe(1);
    const c = crossings[0]!;
    expect(c.areaKm2).toBeGreaterThan(5);
    expect(c.reachesEdge).toBe(true); // the valley starts at the overview's west edge
    expect(c.lon).toBeCloseTo(map.west, 1);
    const fine = buildFlowGrid(valley(64, 64, 33), 64, 64);
    const seg = placeOnEdge(fine, map, c.lon, c.lat, 8);
    expect(seg.side).toBe('W');
    expect(seg.rangeStart).toBeLessThanOrEqual(33);
    expect(seg.rangeEnd).toBeGreaterThanOrEqual(33);
    expect(expandBbox(map, 12_000).west).toBeLessThan(map.west);
  });

  it('finds the river crossing a catchment-part wall and lists wall cells facing it', () => {
    const fine = buildFlowGrid(valley(64, 64, 32), 64, 64);
    const mask = new Uint8Array(64 * 64);
    for (let y = 8; y < 56; y++) for (let x = 32; x < 64; x++) mask[y * 64 + x] = 1;
    const entries = findWallEntries(fine, mask, 0.0009, 0.5);
    expect(entries.length).toBe(1);
    const e = entries[0]!;
    expect(e.side).toBe('W');
    expect(e.cells).toContain(32 * 64 + 32);
    expect(e.areaKm2).toBeGreaterThan(1);
    const grid = createGridConfig({ nx: 64, ny: 64, dx: 30 });
    const compiled = compileBoundaries(grid, [{ side: e.side, rangeStart: 0, rangeEnd: 0, type: 'inflow', wallCells: e.cells, series: [{ tSec: 0, value: 1 }] }], mask);
    expect(compiled.wallInflows.length).toBe(1);
  });
});

describe('Session 25.3 (c): boundary specs and the trust boundary', () => {
  const scenarioWithPart = () => {
    const s = buildBlankScenario({ widthM: 256, lengthM: 256, cellSizeM: 4, terrain: 'flat' });
    expect([s.grid.nx, s.grid.ny]).toEqual([64, 64]);
    const mask = new Uint8Array(64 * 64);
    for (let y = 8; y < 56; y++) for (let x = 32; x < 64; x++) mask[y * 64 + x] = 1;
    return { ...s, domain: encodeScenarioDomain(mask, 'wall')! };
  };

  it('appends wall and edge inflows, drops specs that cannot act on the map, survives save/load', () => {
    const s = scenarioWithPart();
    const plan = (id: string, target: PlannedInflow['target']): PlannedInflow => ({ id, target, areaKm2: 5, reliefM: 100, reachesEdge: false });
    const specs = buildRiverBoundarySpecs([
      { plan: plan('w', { kind: 'wall', side: 'W', cells: [32 * 64 + 32, 33 * 64 + 32] }), series: [{ tSec: 0, value: 2 }] },
      { plan: plan('out', { kind: 'edge', segment: { side: 'W', rangeStart: 30, rangeEnd: 34, cell: 32 * 64 } }), series: [{ tSec: 0, value: 2 }] },
      { plan: plan('in', { kind: 'edge', segment: { side: 'E', rangeStart: 30, rangeEnd: 34, cell: 32 * 64 + 63 } }), series: [{ tSec: 0, value: 2 }] },
    ], null, 75, STORM);
    const { scenario, dropped } = applyRiverBoundaries(s, specs);
    expect(dropped).toBe(1); // the west edge lies outside the map part
    const back = deserializeScenario(serializeScenario(scenario));
    expect(back.boundaries.filter((b) => b.type === 'inflow').length).toBe(2);
    // Session 25.4: one inflow gauge per kept river (geometric fallback without a flow grid), kept through save/load.
    expect(back.gauges.filter((g) => g.id.startsWith('river-inflow-')).map((g) => g.labelKey)).toEqual(['gauge.riverInflow.W', 'gauge.riverInflow.E']);
  });

  it('rejects wall inflows that are not on the wall, have no map shape, or list too many cells', () => {
    const s = scenarioWithPart();
    const bad = (wallCells: number[]) => ({ ...s, boundaries: [...s.boundaries, { side: 'W' as const, rangeStart: 0, rangeEnd: 0, type: 'inflow' as const, wallCells, series: [{ tSec: 0, value: 1 }] }] });
    expect(() => deserializeScenario(JSON.stringify(bad([32 * 64 + 40])))).toThrow(/wall/);
    expect(() => deserializeScenario(JSON.stringify(bad(Array.from({ length: 65 }, (_, k) => (8 + k % 48) * 64 + 32))))).toThrow(/64/);
    const noShape = { ...bad([32 * 64 + 32]), domain: undefined };
    expect(() => deserializeScenario(JSON.stringify(noShape))).toThrow(/map shape/);
    const grid = createGridConfig({ nx: 64, ny: 64, dx: 4 });
    expect(() => compileBoundaries(grid, [{ side: 'W', rangeStart: 0, rangeEnd: 0, type: 'open', wallCells: [32 * 64 + 32] }], new Uint8Array(4096))).toThrow(/inflow/);
  });

  it('builds downstream specs only from existing types (open / fixed_stage), rating rises with discharge', () => {
    const seg = { side: 'E' as const, rangeStart: 10, rangeEnd: 14, cell: 12 * 64 + 63 };
    const ds = { segment: seg, stageDepthM: 1.5, bedZ: 100, slope: 0.002, mapAreaKm2: 4, mapReliefM: 50 };
    expect(buildRiverBoundarySpecs([], { ...ds, mode: 'free' }, 75, STORM)).toEqual([]);
    expect(buildRiverBoundarySpecs([], { ...ds, mode: 'open' }, 75, STORM)[0]!.type).toBe('open');
    const stage = buildRiverBoundarySpecs([], { ...ds, mode: 'stage' }, 75, STORM)[0]!;
    expect(stage.type).toBe('fixed_stage');
    expect(stage.series).toEqual([{ tSec: 0, value: 101.5 }]);
    const rating = buildRiverBoundarySpecs([], { ...ds, mode: 'rating' }, 80, STORM)[0]!;
    expect(rating.type).toBe('fixed_stage');
    const levels = rating.series!.map((p) => p.value);
    expect(Math.max(...levels)).toBeGreaterThan(levels[0]!);
    const r = ratingStageSeries([{ tSec: 0, value: 1 }, { tSec: 60, value: 50 }], 10, 0.001);
    expect(r[1]!.value).toBeGreaterThan(r[0]!.value);
    expect(sumSeries([[{ tSec: 0, value: 1 }], [{ tSec: 0, value: 0 }, { tSec: 10, value: 4 }]])).toEqual([{ tSec: 0, value: 1 }, { tSec: 10, value: 5 }]);
  });
});

describe('Session 25.3 (d): UI texts, help entry and the honest panel', () => {
  it('has identical, non-empty river keys in EN and DE, with the ±30–50 % label and the "please enter" hint', () => {
    expect(Object.keys(deRiver).sort()).toEqual(Object.keys(enRiver).sort());
    for (const v of [...Object.values(enRiver), ...Object.values(deRiver)]) expect(v.trim().length).toBeGreaterThan(0);
    expect(enRiver['panel.river.estimate']).toContain('±30–50 %');
    expect(deRiver['panel.river.estimate']).toContain('±30–50 %');
    expect(deRiver['panel.river.large']).toMatch(/Bitte gib den Abfluss ein/);
  });

  it('lists the river panel in the help sheet under Map (opened via the real-place row)', () => {
    const entry = HELP_ENTRIES.find((e) => e.id === 'riverInflow');
    expect(entry?.group).toBe('map');
    expect(entry?.tab).toBe('scenarios');
    expect(entry?.selector).toBe('[data-find="onlineMap"]');
  });

  it('renders estimate, manual field, large-river request, the fold-out and the downstream choice in EN and DE', () => {
    const seg = { side: 'W' as const, rangeStart: 30, rangeEnd: 34, cell: 32 * 64 };
    const small: PlannedInflow = { id: 'a', target: { kind: 'edge', segment: seg }, areaKm2: 12, reliefM: 300, reachesEdge: false };
    const big: PlannedInflow = { id: 'b', target: { kind: 'wall', side: 'N', cells: [70] }, areaKm2: 900, reliefM: 900, reachesEdge: true };
    const noop = () => {};
    const state: RiverInflowState = {
      loading: false, failed: false, search: 'standard', soil: 'B', cover: 'mixed', moisture: 'normal', cn: 69,
      downstreamMode: 'stage', stageDepthM: 1.5,
      rows: [
        { plan: small, estimate: estimateInflowHydrograph({ areaKm2: 12, reliefM: 300, cn: 69, storm: STORM }), large: false, included: true, manualText: '', manual: null },
        { plan: big, estimate: null, large: true, included: true, manualText: '', manual: null },
      ],
      plan: { inflows: [small, big], downstream: { segment: { ...seg, side: 'E' }, bedZ: 10, slope: 0.01, mapAreaKm2: 4, mapReliefM: 40 }, exitInside: false },
      setSearch: noop, setSoil: noop, setCover: noop, setMoisture: noop, setIncluded: noop, setManual: noop,
      setDownstreamMode: noop, setStageDepthM: noop, retry: noop, wrap: (b) => b,
    };
    for (const locale of ['en', 'de'] as const) {
      const html = renderToStaticMarkup(createElement(RiverInflowPanel, { t: createTranslator(locale), locale, state }));
      expect(html).toContain('data-find="riverInflow"');
      expect(html).toContain('data-find="riverOutflow"');
      expect(html).toContain('±30–50 %');
      expect(html).toContain(locale === 'en' ? 'River at the west edge' : 'Fluss am Westrand');
      expect(html).toContain(locale === 'en' ? 'Please enter the discharge' : 'Bitte gib den Abfluss ein');
      expect(html).toContain(locale === 'en' ? 'Calculate more precisely' : 'Genauer berechnen');
      expect(html).toContain('type="radio"');
      expect(html).toContain(locale === 'en' ? 'm above the river bed' : 'm über der Flusssohle');
    }
    expect(fmtQ(12.34, 'de')).toBe('12');
    expect(fmtQ(1.25, 'de')).toBe('1,3');
    expect(parseDischarge('12,5')).toBe(12.5);
    expect(parseDischarge('-1')).toBeNull();
    expect(parseDischarge('')).toBeNull();
  });
});

describe('Session 25.3 (e): estimated rivers follow a new rain', () => {
  const plan: PlannedInflow = { id: 'a', target: { kind: 'edge', segment: { side: 'E', rangeStart: 30, rangeEnd: 34, cell: 32 * 64 + 63 } }, areaKm2: 20, reliefM: 250, reachesEdge: false };
  const big: PlannedInflow = { ...plan, id: 'b', areaKm2: 1200 };
  const ds = { segment: { side: 'W' as const, rangeStart: 10, rangeEnd: 12, cell: 11 * 64 }, mode: 'rating' as const, stageDepthM: 0, bedZ: 5, slope: 0.003, mapAreaKm2: 3, mapReliefM: 40 };
  const peak = (s: readonly { value: number }[] | undefined) => Math.max(...(s ?? []).map((p) => p.value));
  const heavy = { segments: [{ durationSec: 7200, intensityMmPerHr: 60, tempC: 15 }] };

  it('recomputes estimated inflows and the rating stage for a heavier storm, keeps own steady values and manual peaks', () => {
    const specs = buildRiverBoundarySpecs([
      { plan, series: inflowSeriesFor(plan, 75, STORM, null)! },
      { plan: { ...plan, id: 'm' }, series: inflowSeriesFor(plan, 75, STORM, 30)!, manualPeakM3s: 30 },
      { plan: big, series: inflowSeriesFor(big, 75, STORM, 400)!, manualPeakM3s: 400 },
    ], ds, 75, STORM);
    expect(specs[0]!.estimate).toEqual({ kind: 'inflow', areaKm2: 20, reliefM: 250, cn: 75 });
    expect(specs[2]!.estimate).toBeUndefined(); // the large river's own steady value does not depend on the rain
    expect(specs[3]!.estimate?.kind).toBe('rating');
    const next = recomputeEstimatedBoundaries(specs, heavy)!;
    expect(peak(next[0]!.series)).toBeGreaterThan(peak(specs[0]!.series) * 1.5);
    expect(peak(next[1]!.series)).toBeCloseTo(30, 1);
    expect(next[2]).toBe(specs[2]);
    expect(peak(next[3]!.series)).toBeGreaterThan(peak(specs[3]!.series));
    expect(recomputeEstimatedBoundaries([{ side: 'W', rangeStart: 0, rangeEnd: 3, type: 'inflow', series: [{ tSec: 0, value: 1 }] }], heavy)).toBeNull();
  });

  it('keeps the estimate through save/load and rejects broken estimates', () => {
    const s = buildBlankScenario({ widthM: 256, lengthM: 256, cellSizeM: 4, terrain: 'flat' });
    const specs = buildRiverBoundarySpecs([{ plan, series: inflowSeriesFor(plan, 75, STORM, null)! }], null, 75, STORM);
    const withRiver = applyRiverBoundaries(s, specs).scenario;
    expect(deserializeScenario(serializeScenario(withRiver)).boundaries.at(-1)!.estimate).toEqual(specs[0]!.estimate);
    const broken = (estimate: unknown) => JSON.stringify({ ...withRiver, boundaries: [...s.boundaries, { ...specs[0]!, estimate }] });
    expect(() => deserializeScenario(broken({ kind: 'inflow', areaKm2: 'x', reliefM: 1, cn: 70 }))).toThrow(/areaKm2/);
    expect(() => deserializeScenario(broken({ kind: 'magic' }))).toThrow(/kind/);
    expect(() => deserializeScenario(broken({ kind: 'inflow', areaKm2: 1, reliefM: 1, cn: 400 }))).toThrow(/range/);
  });
});

describe('Session 25.3 (f): the Worker takes the recomputed rivers with the new rain', () => {
  it('SET_HYETOGRAPH with boundaries replaces the engine and host boundaries; without them it leaves them alone', () => {
    const calls: string[] = [];
    let hostBoundaries: unknown = null;
    const engine = { setHyetograph: () => calls.push('rain'), setBoundaries: () => calls.push('boundaries') };
    const host = {
      requireEngine: () => engine, setBoundaries: (b: unknown) => { hostBoundaries = b; },
      emitFrameOrTelemetry: () => calls.push('emit'),
    } as unknown as WorkerCommandRouterHost;
    const b = [{ side: 'W' as const, rangeStart: 0, rangeEnd: 2, type: 'inflow' as const, series: [{ tSec: 0, value: 3 }] }];
    routeWorkerCommand(host, { type: 'SET_HYETOGRAPH', hyetograph: STORM, boundaries: b });
    expect(calls).toEqual(['rain', 'boundaries', 'emit']);
    expect(hostBoundaries).toEqual(b);
    calls.length = 0;
    routeWorkerCommand(host, { type: 'SET_HYETOGRAPH', hyetograph: STORM });
    expect(calls).toEqual(['rain', 'emit']);
  });
});
