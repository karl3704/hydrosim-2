import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SimEngine } from '../../src/core/engine/simEngine';
import { barrierXIndex } from '../../src/core/state/arena';
import { DOMAIN_WALL_CREST } from '../../src/core/state/domainMask';
import { createTranslator, type Locale } from '../../src/i18n/i18n';
import { de } from '../../src/i18n/de';
import { en } from '../../src/i18n/en';
import { normalizedToCellPolygon, polygonArea, rasterizePolygonMask, simplifyStroke } from '../../src/io/polygonMask';
import { encodeUint8Rle } from '../../src/io/rasterEncoding';
import { deserializeScenario, extractScenarioFromArena, serializeScenario, validateScenarioFileV1 } from '../../src/io/scenarioCodec';
import { decodeScenarioDomainMask } from '../../src/io/scenarioDomain';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { applyScenarioOutline } from '../../src/io/scenarioOutline';
import { type ScenarioFileV1 } from '../../src/io/scenarioTypes';
import { buildBlankScenario } from '../../src/presets/blankScenario';
import { estimateDeviceBudget, readDeviceProfile, suggestCellSize } from '../../src/presets/deviceBudget';
import { NewMapDialog } from '../../src/ui/panels/NewMapDialog';
import { applyEditorBrush } from '../../src/worker/brushApplier';
import { OUTSIDE_MAP_LANDUSE, packTerrainOneShotBuffers } from '../../src/worker/terrainOneShotPacker';

const DIAMOND = [[0.5, 0.05], [0.95, 0.5], [0.5, 0.95], [0.05, 0.5]] as const;

function shaped(edge: 'wall' | 'outfall' = 'wall'): ScenarioFileV1 {
  return buildBlankScenario({ widthM: 256, lengthM: 256, cellSizeM: 4, terrain: 'tilted', outline: DIAMOND, outlineEdge: edge });
}

describe('Session 25.1 (a): polygon rasterization', () => {
  it('fills cells whose centre lies inside (even-odd), exact for an axis-aligned rectangle', () => {
    const m = rasterizePolygonMask(16, 16, [[2, 3], [10, 3], [10, 7], [2, 7]]);
    let n = 0;
    for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
      const inside = x >= 2 && x < 10 && y >= 3 && y < 7;
      expect(m[y * 16 + x]).toBe(inside ? 1 : 0);
      n += m[y * 16 + x]!;
    }
    expect(n).toBe(32);
  });

  it('approximates the polygon area and simplifies freehand strokes without losing the shape', () => {
    const poly = normalizedToCellPolygon(DIAMOND, 64, 64);
    const mask = rasterizePolygonMask(64, 64, poly);
    const cells = mask.reduce((a, b) => a + b, 0);
    expect(Math.abs(cells - Math.abs(polygonArea(poly)))).toBeLessThan(0.05 * cells);
    const circle = Array.from({ length: 400 }, (_, i) => [0.5 + 0.3 * Math.cos(i / 63.66), 0.5 + 0.3 * Math.sin(i / 63.66)] as const);
    const simple = simplifyStroke(circle, 0.004, 0.0025);
    expect(simple.length).toBeLessThan(120);
    expect(Math.abs(Math.abs(polygonArea(simple)) - Math.PI * 0.09)).toBeLessThan(0.01);
    // A stroke that ends exactly where it started (the usual freehand loop) must survive simplification.
    const closed = [...circle, circle[0]!];
    const simpleClosed = simplifyStroke(closed, 0.004, 0.0025);
    expect(simpleClosed.length).toBeGreaterThan(8);
    expect(Math.abs(Math.abs(polygonArea(simpleClosed)) - Math.PI * 0.09)).toBeLessThan(0.01);
  });
});

describe('Session 25.1 (b): ScenarioFileV1 domain block', () => {
  it('builds a shaped wizard map, validates it and round-trips mask + edge through JSON and the arena', () => {
    const s = shaped('outfall');
    expect(s.domain?.edge).toBe('outfall');
    const back = deserializeScenario(serializeScenario(s));
    expect(back.domain).toEqual(s.domain);
    const arena = hydrateScenarioToArena(back).arena;
    const st = arena.domain.state!;
    expect(Array.from(st.mask)).toEqual(Array.from(decodeScenarioDomainMask(s.domain!, arena.cellCount)));
    const extracted = extractScenarioFromArena(arena, { ...back, season: back.season });
    expect(extracted.domain).toEqual(s.domain);
    expect(() => validateScenarioFileV1(extracted)).not.toThrow();
  });

  it('keeps mask walls out of the saved barrier list and restores them on load', () => {
    const s = shaped('wall');
    const arena = hydrateScenarioToArena(s).arena;
    const infFaces = Array.from(arena.barrierX).filter((v) => v === DOMAIN_WALL_CREST).length;
    expect(infFaces).toBeGreaterThan(10);
    const extracted = extractScenarioFromArena(arena, { ...s });
    expect(extracted.rasters.barriersX ?? []).toHaveLength(0);
    expect(extracted.soilProfiles ?? []).toHaveLength(0); // sealed outside cells are not saved as extra soil columns
    const again = hydrateScenarioToArena(extracted).arena;
    expect(Array.from(again.barrierX).filter((v) => v === DOMAIN_WALL_CREST).length).toBe(infFaces);
  });

  it('rejects malformed domain blocks at the trust boundary', () => {
    const s = shaped();
    const n = s.grid.nx * s.grid.ny;
    const bad = (domain: unknown): (() => void) => () => validateScenarioFileV1({ ...s, domain });
    expect(bad({ maskRle: [1, n], edge: 'leaky' })).toThrow(RangeError);
    expect(bad({ maskRle: [2, n], edge: 'wall' })).toThrow(RangeError);
    expect(bad({ maskRle: [1, n - 1], edge: 'wall' })).toThrow(RangeError);
    expect(bad({ maskRle: [0, n], edge: 'wall' })).toThrow(RangeError);
    expect(bad({ maskRle: [1, 10, 0, n - 10], edge: 'wall' })).toThrow(/at least 256/);
    expect(bad('mask')).toThrow(TypeError);
  });

  it('a shape covering every cell stays a plain rectangle; a gauge outside the shape is dropped', () => {
    const plain = buildBlankScenario({ widthM: 256, lengthM: 256, cellSizeM: 4, terrain: 'tilted' });
    expect(applyScenarioOutline(plain, [[-0.1, -0.1], [1.1, -0.1], [1.1, 1.1], [-0.1, 1.1]], 'wall')).toBe(plain);
    const west = applyScenarioOutline(plain, [[0, 0], [0.4, 0], [0.4, 1], [0, 1]], 'wall');
    expect(west.domain).toBeDefined();
    expect(west.gauges).toHaveLength(0); // the default outlet gauge sits at the east edge
    expect(() => validateScenarioFileV1(west)).not.toThrow();
  });
});

describe('Session 25.1 (c): worker side', () => {
  it('brushes never change cells outside the shape, and mask-edge walls cannot be erased', () => {
    const s = shaped('wall');
    const arena = hydrateScenarioToArena(s).arena;
    const engine = new SimEngine({ arena, boundaries: s.boundaries, enableSubsurface: false });
    const corner = 0; // (0,0) is outside the diamond
    const zBefore = arena.z[corner]!;
    applyEditorBrush(engine, { kind: 'raise_lower', centerX: 0, centerY: 0, radiusCells: 3, deltaM: 2 });
    expect(arena.z[corner]).toBe(zBefore);
    const nx = arena.config.nx;
    const row = 32; let fx = 1;
    while (arena.barrierX[barrierXIndex(nx, fx, row)] !== DOMAIN_WALL_CREST) fx++;
    applyEditorBrush(engine, { kind: 'draw_barrier', axis: 'x', x: fx, y: row, crestM: -Infinity });
    expect(arena.barrierX[barrierXIndex(nx, fx, row)]).toBe(DOMAIN_WALL_CREST);
  });

  it('marks outside cells for the renderer with the landuse sentinel and zero-height edge curtain', () => {
    const arena = hydrateScenarioToArena(shaped()).arena;
    const cols = 2 * (arena.config.nx + arena.config.ny);
    const packed = packTerrainOneShotBuffers(arena, cols, arena.config.nLayers);
    expect(packed.landuse[0]).toBe(OUTSIDE_MAP_LANDUSE);
    const centre = (arena.config.ny / 2) * arena.config.nx + arena.config.nx / 2;
    expect(packed.landuse[centre]).not.toBe(OUTSIDE_MAP_LANDUSE);
    expect(packed.edgeLayerDepthM[0]).toBe(0); // north-west corner column is outside
  });
});

describe('Session 25.1 (d): device budget', () => {
  const laptop = readDeviceProfile({ deviceMemory: 8, hardwareConcurrency: 12 });
  const pi = readDeviceProfile({ deviceMemory: 4, hardwareConcurrency: 4 });

  it('reads navigator hints with honest fallbacks', () => {
    expect(readDeviceProfile(undefined)).toEqual({ memoryGb: 4, memoryKnown: false, cores: 4 });
    expect(laptop.memoryKnown).toBe(true);
  });

  it('grades speed and memory by device and warns about coarse cells and oversize grids', () => {
    const small = estimateDeviceBudget({ nx: 256, ny: 256, dx: 4 }, laptop);
    expect(small.speedTier).toBe('smooth');
    expect(small.warnings).toEqual([]);
    const big = estimateDeviceBudget({ nx: 2048, ny: 2048, dx: 1, nLayers: 10 }, pi);
    expect(big.warnings).toContain('memory_over');
    expect(big.warnings).toContain('slow');
    expect(estimateDeviceBudget({ nx: 64, ny: 64, dx: 16 }, laptop).warnings).toContain('coarse_streams');
    const masked = estimateDeviceBudget({ nx: 512, ny: 512, dx: 2, mapCells: 512 * 128 }, laptop);
    expect(masked.approxSpeed).toBeGreaterThan(estimateDeviceBudget({ nx: 512, ny: 512, dx: 2 }, laptop).approxSpeed);
  });

  it('suggests finer cells on a strong laptop than on a Pi 5 for the same area', () => {
    const sizes = [1, 2, 4, 8, 16, 32];
    const a = suggestCellSize(2048, 2048, sizes, laptop);
    const b = suggestCellSize(2048, 2048, sizes, pi);
    expect(a).toBeLessThanOrEqual(b);
    expect(suggestCellSize(1024, 1024, sizes, pi)).toBeGreaterThanOrEqual(4);
  });
});

describe('Session 25.1 (e): EN/DE copy and wizard markup', () => {
  it('has identical shape/budget keys in EN and DE', () => {
    const pick = (o: object): string[] => Object.keys(o).filter((k) => k.startsWith('panel.outline.') || k.startsWith('panel.budget.')).sort();
    expect(pick(de)).toEqual(pick(en));
    expect(pick(en).length).toBeGreaterThan(20);
  });

  it.each(['en', 'de'] as const)('renders the outline modes with a calm default hint (%s)', (locale: Locale) => {
    const t = createTranslator(locale);
    const html = renderToStaticMarkup(createElement(NewMapDialog, { open: false, locale, t, hasUnsavedEdits: false, onClose: () => undefined, onCreate: () => undefined }));
    for (const m of ['whole', 'freehand', 'corners'] as const) expect(html).toContain(t(`panel.outline.mode.${m}`));
    expect(html).toContain(t('panel.outline.hint.whole'));
    expect(html).not.toMatch(/NaN|undefined|\{[a-z]+\}/);
  });

  it('round-trips a domain mask through RLE unchanged', () => {
    const mask = new Uint8Array(512).fill(1, 100, 400);
    expect(Array.from(decodeScenarioDomainMask({ maskRle: encodeUint8Rle(mask), edge: 'wall' }, 512))).toEqual(Array.from(mask));
  });
});
