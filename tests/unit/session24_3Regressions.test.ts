import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createTranslator, type Locale } from '../../src/i18n/i18n';
import { de } from '../../src/i18n/de';
import { en } from '../../src/i18n/en';
import { decodeFloat32Base64 } from '../../src/io/rasterEncoding';
import { deserializeScenario, hydrateScenarioToArena, serializeScenario } from '../../src/io/scenarioCodec';
import {
  BLANK_CELL_SIZES_M,
  BLANK_LAND_COVERS,
  BLANK_TERRAIN_KINDS,
  buildBlankScenario,
  planBlankMap,
  snapBlankMapSize,
  type BlankMapSpec,
  type BlankTerrainKind,
} from '../../src/presets/blankScenario';
import { generateBlankElevation } from '../../src/presets/blankTerrain';
import { SceneManager } from '../../src/renderer/sceneManager';
import { NewMapDialog } from '../../src/ui/panels/NewMapDialog';
import { formatNoticeMessage } from '../../src/ui/panels/noticeFormatter';
import { SimController } from '../../src/ui/simController';
import { createInProcessWorkerPair } from './openDataTestHelpers';

const SMALL: Omit<BlankMapSpec, 'terrain'> = { name: 'Test Map', widthM: 512, lengthM: 256, cellSizeM: 8 };

function elevation(scn: ReturnType<typeof buildBlankScenario>): Float32Array {
  return decodeFloat32Base64(scn.rasters.elevationB64, scn.grid.nx * scn.grid.ny);
}

describe('Session 24.3 (a): size planning, snapping and RAM / speed hint', () => {
  it('snaps both sides to whole blocks of 16 cells and clamps to 32..2048 cells (Session 25.1: device budget, not a fixed cap)', () => {
    expect(snapBlankMapSize(1000, 4)).toBe(1024);
    expect(snapBlankMapSize(1, 4)).toBe(128);
    expect(snapBlankMapSize(1_000_000, 4)).toBe(8192);
    expect(snapBlankMapSize(Number.NaN, 2)).toBe(64);
    for (const dx of BLANK_CELL_SIZES_M) {
      for (const raw of [37, 250, 777, 3333]) {
        const snapped = snapBlankMapSize(raw, dx);
        expect((snapped / dx) % 16).toBe(0);
      }
    }
  });

  it('defaults to the Raspberry Pi 5 friendly 256² grid and grades heavier grids honestly', () => {
    const pi = planBlankMap(1024, 1024, 4);
    expect([pi.nx, pi.ny, pi.tier]).toEqual([256, 256, 'comfortable']);
    expect(pi.arenaMegabytes).toBeGreaterThan(5);
    expect(pi.arenaMegabytes).toBeLessThan(30);
    expect(planBlankMap(1024, 1024, 2).tier).toBe('moderate');
    const big = planBlankMap(1024, 1024, 1);
    expect([big.nx, big.ny, big.tier]).toEqual([1024, 1024, 'heavy']);
    expect(big.arenaMegabytes).toBeGreaterThan(pi.arenaMegabytes * 10);
    const rect = planBlankMap(2048, 512, 4);
    expect([rect.nx, rect.ny]).toEqual([512, 128]);
  });

  it('rejects unsupported cell sizes and non-positive lengths', () => {
    expect(() => planBlankMap(1024, 1024, 3)).toThrow(RangeError);
    expect(() => planBlankMap(0, 1024, 4)).toThrow(RangeError);
    expect(() => planBlankMap(1024, Number.NaN, 4)).toThrow(RangeError);
  });
});

describe('Session 24.3 (b): deterministic starting terrains', () => {
  const nx = 64;
  const ny = 32;
  const dx = 8;
  const row = (z: Float32Array, y: number) => Array.from({ length: nx }, (_, x) => z[y * nx + x]!);

  it('is bit-identical for the same inputs and finite everywhere', () => {
    for (const kind of BLANK_TERRAIN_KINDS) {
      const a = generateBlankElevation(kind, nx, ny, dx, 7);
      const b = generateBlankElevation(kind, nx, ny, dx, 7);
      expect(Array.from(a)).toEqual(Array.from(b));
      for (const v of a) { expect(Number.isFinite(v)).toBe(true); expect(v).toBeGreaterThan(20); }
    }
  });

  it('flat is level, tilted falls steadily to the east, valleys are lowest on the axis and drain east', () => {
    const flat = generateBlankElevation('flat', nx, ny, dx);
    expect(new Set(Array.from(flat)).size).toBe(1);

    const tilted = generateBlankElevation('tilted', nx, ny, dx);
    const r = row(tilted, 5);
    for (let x = 1; x < nx; x++) expect(r[x]!).toBeLessThan(r[x - 1]!);
    expect((r[0]! - r[nx - 1]!) / ((nx - 1) * dx)).toBeCloseTo(0.02, 3);

    for (const kind of ['v_valley', 'u_valley'] as const) {
      const z = generateBlankElevation(kind, nx, ny, dx);
      const mid = ny / 2;
      for (let x = 0; x < nx; x += 9) {
        expect(z[mid * nx + x]!).toBeLessThan(z[2 * nx + x]!);
        expect(z[mid * nx + x]!).toBeLessThan(z[(ny - 3) * nx + x]!);
        expect(Math.abs(z[2 * nx + x]! - z[(ny - 3) * nx + x]!)).toBeLessThan(1.5);
      }
      expect(z[mid * nx + nx - 1]!).toBeLessThan(z[mid * nx]!);
    }
    const u = generateBlankElevation('u_valley', nx, ny, dx);
    const v = generateBlankElevation('v_valley', nx, ny, dx);
    // U has a broader flat floor than V at the same distance from the axis.
    const off = ny / 2 + 3;
    expect(u[off * nx + 20]! - u[(ny / 2) * nx + 20]!).toBeLessThan(v[off * nx + 20]! - v[(ny / 2) * nx + 20]!);
  });

  it('hills depend on the pattern number, never dip below the fall line and stay gentle', () => {
    const a = generateBlankElevation('hills', nx, ny, dx, 1);
    const b = generateBlankElevation('hills', nx, ny, dx, 2);
    expect(Array.from(a)).not.toEqual(Array.from(b));
    // Bumps only rise above the gentle fall; the outlet (east) edge stays smooth and low.
    for (let y = 0; y < ny; y++) expect(a[y * nx + nx - 1]!).toBeLessThan(50.6);
    for (const v of a) expect(v).toBeGreaterThanOrEqual(50);
    let maxSlope = 0;
    for (let y = 0; y < ny; y++) for (let x = 1; x < nx; x++) maxSlope = Math.max(maxSlope, Math.abs(a[y * nx + x]! - a[y * nx + x - 1]!) / dx);
    expect(maxSlope).toBeGreaterThan(0.005);
    expect(maxSlope).toBeLessThan(0.3);
  });
});

describe('Session 24.3 (c): blank ScenarioFileV1 is valid, hydratable and roundtrips', () => {
  it.each(BLANK_TERRAIN_KINDS)('builds a validated %s map with default boundaries and an outlet gauge', (terrain: BlankTerrainKind) => {
    const scn = buildBlankScenario({ ...SMALL, terrain, soil: 'clayHillslope', landCover: 'deciduous_forest', nLayers: 7 });
    expect([scn.grid.nx, scn.grid.ny, scn.grid.dx, scn.grid.nLayers]).toEqual([64, 32, 8, 7]);
    expect(scn.soilTemplates).toHaveLength(7);
    expect(scn.provenance).toEqual({ source: 'procedural', manualEditsApplied: false });
    expect(scn.id.startsWith('custom-test-map-')).toBe(true);

    const outfalls = scn.boundaries.filter((b) => b.type === 'free_outfall');
    expect(outfalls).toHaveLength(1);
    expect(outfalls[0]!.side).toBe('E');
    expect(scn.boundaries.filter((b) => b.type === 'wall').map((b) => b.side).sort()).toEqual(['N', 'S', 'W']);
    for (const b of scn.boundaries) expect(b.rangeEnd).toBe(b.side === 'N' || b.side === 'S' ? 63 : 31);

    const [gauge] = scn.gauges;
    expect(scn.gauges).toHaveLength(1);
    for (const [gx, gy] of [gauge!.cellsA, gauge!.cellsB]) {
      expect(gx).toBeGreaterThanOrEqual(0); expect(gx).toBeLessThan(64);
      expect(gy).toBeGreaterThanOrEqual(0); expect(gy).toBeLessThan(32);
    }

    const arena = hydrateScenarioToArena(scn).arena;
    expect(arena.cellCount).toBe(64 * 32);
    expect(new Set(Array.from(arena.vegType))).toEqual(new Set([5]));
    expect(arena.z[0]).toBeCloseTo(elevation(scn)[0]!, 5);
  });

  it('always drains over the east edge and respects land cover / soil choices', () => {
    const scn = buildBlankScenario({ ...SMALL, terrain: 'flat', landCover: 'bare', soil: 'peatMoor' });
    expect(scn.boundaries.find((b) => b.type === 'free_outfall')!.side).toBe('E');
    expect(hydrateScenarioToArena(scn).arena.vegType[0]).toBe(0);
    expect(scn.soilTemplates[0]!.materialId).toBe(8);
    for (const cover of BLANK_LAND_COVERS) expect(() => buildBlankScenario({ ...SMALL, terrain: 'hills', landCover: cover })).not.toThrow();
  });

  it('snaps off-grid sizes, is deterministic, and survives a JSON roundtrip', () => {
    const spec: BlankMapSpec = { name: '  Niederung  ', widthM: 300, lengthM: 300, cellSizeM: 4, terrain: 'hills', seed: 5 };
    const a = buildBlankScenario(spec);
    expect([a.grid.nx, a.grid.ny]).toEqual([80, 80]);
    expect(a.name.de).toBe('Niederung');
    expect(buildBlankScenario(spec).rasters.elevationB64).toBe(a.rasters.elevationB64);
    const back = deserializeScenario(serializeScenario(a, false));
    expect(back.rasters.elevationB64).toBe(a.rasters.elevationB64);
    expect(back.id).toBe(a.id);
    expect(buildBlankScenario({ ...spec, name: '' }).name).toEqual({ en: 'My map', de: 'Meine Karte' });
  });
});

describe('Session 24.3 (d): SimController integration', () => {
  it('creates every landscape, shapes it with a brush, rains, conserves mass < 1e-6 and saves/loads', () => {
    const { client } = createInProcessWorkerPair();
    const sceneManager = new SceneManager({ initialQuality: 'pi5', autoStartLoop: false });
    const controller = new SimController({ workerClient: client, renderer: sceneManager, initialQuality: 'pi5' });

    for (const terrain of BLANK_TERRAIN_KINDS) {
      const scn = controller.createNewMap({ ...SMALL, terrain });
      expect(scn).not.toBeNull();
      const st0 = controller.getState();
      expect(st0.activeScenario?.id).toBe(scn!.id);
      expect(st0.activePresetId).toBeNull();
      expect(st0.notice?.code).toBe('new_map_created');

      controller.setEditorTool('raise_lower');
      controller.updateEditorConfig({ radiusCells: 4, deltaM: 2, raiseLowerMode: 'raise' });
      expect(controller.applyBrushAtCell([32, 16])).toBe(true);
      expect(controller.getState().hasManualEdits).toBe(true);

      for (let i = 0; i < 12; i++) controller.stepOnce(2.0);
      const st = controller.getState();
      expect(st.telemetry!.simTimeSec).toBeGreaterThan(0);
      expect(st.telemetry!.massBalance.relativeError).toBeLessThan(1e-6);
    }

    const exported = controller.exportScenarioJson(false)!;
    expect(exported.scenario.provenance?.manualEditsApplied).toBe(true);
    const reopened = controller.importScenarioJson(exported.json);
    expect(reopened?.grid.nx).toBe(64);
    expect(reopened?.rasters.elevationB64).toBe(exported.scenario.rasters.elevationB64);
  });

  it('formats the "map created" notice in EN and DE and reports no error for the wizard defaults', () => {
    const { client } = createInProcessWorkerPair();
    const controller = new SimController({ workerClient: client, renderer: new SceneManager({ initialQuality: 'pi5', autoStartLoop: false }), initialQuality: 'pi5' });
    expect(controller.createNewMap({ name: 'Bach', widthM: 1024, lengthM: 1024, cellSizeM: 4, terrain: 'tilted' })).not.toBeNull();
    const notice = controller.getState().notice!;
    expect(formatNoticeMessage(notice, 'en', createTranslator('en'))).toBe('New map “Bach” created (256×256, 4.0 m/cell). Shape it with the brushes.');
    expect(formatNoticeMessage(notice, 'de', createTranslator('de'))).toBe('Neue Karte „Bach“ angelegt (256×256, 4,0 m/Zelle). Forme sie mit den Pinseln.');
    expect(controller.createNewMap({ widthM: 1024, lengthM: 1024, cellSizeM: 3 as never, terrain: 'flat' })).toBeNull();
    expect(controller.getState().notice?.kind).toBe('error');
  });
});

describe('Session 24.3 (e): EN/DE copy and wizard markup', () => {
  it('has the same wizard keys in EN and DE for every terrain, cell size and speed tier', () => {
    const enKeys = Object.keys(en).filter((k) => k.startsWith('panel.newMap.')).sort();
    const deKeys = Object.keys(de).filter((k) => k.startsWith('panel.newMap.')).sort();
    expect(deKeys).toEqual(enKeys);
    for (const kind of BLANK_TERRAIN_KINDS) {
      expect(en).toHaveProperty(`panel.newMap.terrain.${kind}`);
      expect(en).toHaveProperty(`panel.newMap.terrain.${kind}.hint`);
    }
    for (const c of BLANK_CELL_SIZES_M) expect(de).toHaveProperty(`panel.newMap.cell.${c}`);
    for (const tier of ['smooth', 'ok', 'slow']) expect(de).toHaveProperty(`panel.budget.speed.${tier}`);
  });

  it.each(['en', 'de'] as const)('renders a calm wizard with all landscapes and a Pi-5 hint (%s)', (locale: Locale) => {
    const t = createTranslator(locale);
    const html = renderToStaticMarkup(createElement(NewMapDialog, { open: false, locale, t, hasUnsavedEdits: true, onClose: () => undefined, onCreate: () => undefined }));
    for (const kind of BLANK_TERRAIN_KINDS) expect(html).toContain(t(`panel.newMap.terrain.${kind}`));
    expect(html).toContain(t('panel.newMap.unsaved'));
    expect(html).toMatch(locale === 'de' ? /Braucht etwa \d+ MB/ : /Needs about \d+ MB/);
    expect(html).toContain(t('panel.outline.mode.freehand'));
    expect(html).toContain('256 × 256');
    expect(html).not.toMatch(/NaN|undefined|\{[a-z]+\}/);
  });
});
