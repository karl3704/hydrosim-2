import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { computeColumnProfile } from '../../src/core/inspect/columnProfile';
import { type ColumnProfileSnapshot, type ColumnRect } from '../../src/core/inspect/columnTypes';
import { createGridConfig, createSimStateArena, layerIndex } from '../../src/core/state/arena';
import { applySoilProfileToArena, SOIL_MATERIAL_IDS as M, SOIL_MATERIALS, type SoilMaterialId } from '../../src/core/state/soilProfiles';
import { deInspector } from '../../src/i18n/deInspector';
import { enInspector } from '../../src/i18n/enInspector';
import { createTranslator, type Locale } from '../../src/i18n/i18n';
import { ColumnStackSvg } from '../../src/ui/inspector/ColumnStackSvg';
import { ISO_FRAME, layoutIsoColumn, mapDepthToY, spreadLabels, surfaceWaterPx } from '../../src/ui/inspector/columnIsoGeometry';
import { buildColumnViewModel, describeColumnHover } from '../../src/ui/inspector/columnViewModel';
import { materialHexString, shadeHex, soilPatternId, soilPatternKind } from '../../src/ui/inspector/soilColors';
import { SoilPatternDefs } from '../../src/ui/inspector/soilPatterns';

type Layer = { materialId: SoilMaterialId; thicknessM: number; initialSaturation: number };
const L = (materialId: SoilMaterialId, thicknessM: number, initialSaturation: number): Layer => ({ materialId, thicknessM, initialSaturation });

const VALLEY = [L(M.LOAM, 0.25, 0.58), L(M.SANDY_LOAM, 0.45, 0.69), L(M.SAND, 0.8, 1), L(M.GRAVEL, 1.5, 1), L(M.FRACTURED_ROCK, 2, 1), L(M.BEDROCK, 3, 1)];
// Saturated clay over unsaturated sand (perched water) with bedrock from 0.8 m (shallow rock).
const SHALLOW_PERCHED = [L(M.SILT_LOAM, 0.15, 0.5), L(M.CLAY, 0.2, 1), L(M.SAND, 0.25, 0.3), L(M.FRACTURED_ROCK, 0.2, 0.3), L(M.BEDROCK, 2, 1)];
const URBAN = [L(M.URBAN_SEALED, 0.15, 0), L(M.GRAVEL, 0.35, 0.4), L(M.SANDY_LOAM, 0.6, 0.5), L(M.CLAY_LOAM, 1, 0.6), L(M.BEDROCK, 2.5, 1)];
const PEAT_MOOR = [L(M.PEAT, 0.4, 0.9), L(M.LOAMY_SAND, 0.4, 0.6), L(M.SILT_LOAM, 0.6, 0.7), L(M.CLAY, 1, 0.8), L(M.FRACTURED_ROCK, 1.5, 1), L(M.BEDROCK, 2, 1)];

interface ColumnOpts { readonly waterM?: number; readonly landuse?: number; readonly rect?: ColumnRect; readonly wetCells?: number }

function snapshotFor(layers: Layer[], opts: ColumnOpts = {}): ColumnProfileSnapshot {
  const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: layers.length }));
  applySoilProfileToArena(arena, layers);
  arena.landuseId.fill(opts.landuse ?? 2);
  arena.vegType.fill(opts.landuse ?? 2);
  for (let i = 0; i < (opts.wetCells ?? 1); i++) arena.h[i] = opts.waterM ?? 0;
  return computeColumnProfile(arena, opts.rect ?? { x0: 0, y0: 0, x1: 0, y1: 0 });
}

function vmFor(snap: ColumnProfileSnapshot, locale: Locale) {
  return buildColumnViewModel(snap, 2, locale, createTranslator(locale));
}

function svgMarkup(snap: ColumnProfileSnapshot, locale: Locale, trueScale = false): string {
  const t = createTranslator(locale);
  return renderToStaticMarkup(
    createElement(ColumnStackSvg, { t, locale, viewModel: vmFor(snap, locale), trueScale, hoverId: null, onHover: () => undefined }),
  );
}

describe('Session 24.1 — pseudo-3D soil column inspector', () => {
  it('1. geometry: readable compressed axis, exact true-scale mode, honest ticks & non-overlapping labels', () => {
    const input = { layers: VALLEY.map((l, i, a) => ({ topDepthM: a.slice(0, i).reduce((s, x) => s + x.thicknessM, 0), thicknessM: l.thicknessM })),
      surfaceWaterDepthM: 0.4, groundwaterDepthM: 0.5, bedrockDepthM: null, hasSurfaceLabel: true };
    const readable = layoutIsoColumn(input);
    const exact = layoutIsoColumn({ ...input, trueScale: true });
    expect(readable.totalDepthM).toBeCloseTo(8, 6);
    for (const lay of [readable, exact]) {
      lay.bands.forEach((b, i) => {
        expect(b.yBottom).toBeGreaterThan(b.yTop);
        if (i > 0) expect(b.yTop).toBeCloseTo(lay.bands[i - 1]!.yBottom, 6);
      });
      // Every printed tick sits exactly where its depth maps to (scale stays truthful in both modes).
      for (const tk of lay.ticks) expect(tk.y).toBeCloseTo(mapDepthToY(tk.depthM, lay.bands, lay.yGround), 6);
      for (let i = 1; i < lay.labelY.length; i++) expect(lay.labelY[i]! - lay.labelY[i - 1]!).toBeGreaterThanOrEqual(ISO_FRAME.labelGapPx - 1e-6);
      expect(lay.height).toBeGreaterThan(lay.labelY[lay.labelY.length - 1]!);
    }
    const hR = readable.bands.map((b) => b.yBottom - b.yTop);
    const hE = exact.bands.map((b) => b.yBottom - b.yTop);
    expect(hR[0]!).toBeGreaterThanOrEqual(ISO_FRAME.minBandPx);
    expect(hR[0]!).toBeGreaterThan(hE[0]! * 2); // topsoil drawn taller in the readable default ...
    for (let i = 0; i < VALLEY.length; i++) {
      // ... but true-scale bands are proportional to real thickness (within the hairline minimum).
      expect(hE[i]!).toBeCloseTo(Math.max(ISO_FRAME.trueScaleMinBandPx, (VALLEY[i]!.thicknessM / 8) * ISO_FRAME.stackPx), 4);
    }
    expect(surfaceWaterPx(0)).toBe(0);
    expect(surfaceWaterPx(0.01)).toBeGreaterThanOrEqual(4);
    expect(surfaceWaterPx(3)).toBeGreaterThan(surfaceWaterPx(0.4));
    expect(spreadLabels([10, 11, 12], 21, 5, 200)).toEqual([10, 31, 52]);
  });

  it('2. every material has its own procedural texture coloured from SOIL_MATERIALS.colorHex', () => {
    const kinds = new Set(SOIL_MATERIALS.map((m) => soilPatternKind(m.id)));
    expect(kinds.size).toBe(SOIL_MATERIALS.length);
    const allIds = SOIL_MATERIALS.map((m) => m.id).join(',');
    const defs = renderToStaticMarkup(createElement('svg', null, createElement(SoilPatternDefs, { materialKey: allIds })));
    for (const m of SOIL_MATERIALS) {
      expect(materialHexString(m.id)).toBe(`#${m.colorHex.toString(16).padStart(6, '0')}`);
      expect(defs).toContain(`id="${soilPatternId(m.id)}"`);
    }
    expect(defs).toContain(materialHexString(M.SAND)); // sand/loam/clay/peat use the base colour as ground
    expect(defs).toContain(materialHexString(M.PEAT));
    expect((defs.match(/<ellipse/g) ?? []).length).toBeGreaterThanOrEqual(10); // gravel pebbles
    expect(defs).not.toMatch(/<image|href=/); // no bitmap assets
    expect(shadeHex('#808080', 1)).toBe('#ffffff');
    expect(shadeHex('#808080', -1)).toBe('#000000');
    expect(shadeHex('#d9c289', 0)).toBe('#d9c289');
  });

  it('3. plain EN/DE numbers: thickness, "x % filled with water", soaking in, markers for perched water & shallow rock', () => {
    const wet = snapshotFor(VALLEY, { waterM: 0.4 });
    const de = vmFor(wet, 'de');
    const en = vmFor(wet, 'en');
    expect(de.summaryRows.map((r) => r.id)).toEqual(['surfaceWater', 'infiltration', 'rootZone', 'groundwater']);
    expect(de.layers[0]!.thicknessLabel).toBe('0,25 m');
    const topPct = Math.round(wet.layers[0]!.saturation.mean * 100);
    expect(topPct).toBeGreaterThan(50);
    expect(de.layers[0]!.waterLabel).toBe(`${topPct} % mit Wasser gefüllt`);
    expect(en.layers[0]!.waterLabel).toBe(`${topPct}% filled with water`);
    expect(de.layers[5]!.waterLabel).toBe('massiver Fels, kaum Poren');
    expect(de.surfaceWaterLabel).toBe('40 cm Wasser oben');
    expect(de.summaryRows[1]!.value).toMatch(/mm pro Stunde/);
    expect(en.summaryRows[1]!.value).toMatch(/mm per hour/);
    expect(vmFor(snapshotFor(VALLEY), 'de').summaryRows[1]!.value).toBe('Kein stehendes Wasser zum Versickern');
    expect(vmFor(snapshotFor(URBAN, { landuse: 1 }), 'de').summaryRows[1]!.value).toBe('Gar nicht, Boden versiegelt');

    const sp = vmFor(snapshotFor(SHALLOW_PERCHED), 'de');
    expect(sp.isPerched).toBe(true);
    expect(sp.shallowRock).toBe(true);
    expect(sp.bedrockDepthM).toBeCloseTo(0.8, 4);
    const spSvg = svgMarkup(snapshotFor(SHALLOW_PERCHED), 'de');
    expect(spSvg).toContain('Stauwasser');
    expect(spSvg).toContain('Flacher Fels');
    expect(spSvg).toContain('is-rock');
    const valleySvg = svgMarkup(wet, 'en');
    expect(valleySvg).toContain('Groundwater');
    expect(valleySvg).not.toContain('Shallow rock');
    expect(valleySvg).toContain('0.5 m');

    for (const locale of ['en', 'de'] as const) {
      for (const p of [VALLEY, SHALLOW_PERCHED, URBAN, PEAT_MOOR]) {
        for (const l of vmFor(snapshotFor(p), locale).layers) expect(l.explanation.length).toBeGreaterThan(10);
      }
    }
  });

  it('4. drawing: flood prism, sealed asphalt top, area mean + range whiskers, true-scale toggle, no NaN', () => {
    const flooded = svgMarkup(snapshotFor(VALLEY, { waterM: 1.2 }), 'en');
    expect(flooded).toContain('class="hs-iso-water');
    expect(flooded).toContain('1.20 m water on top');
    expect(svgMarkup(snapshotFor(VALLEY), 'en')).not.toContain('class="hs-iso-water');
    const urban = svgMarkup(snapshotFor(URBAN, { landuse: 1 }), 'de');
    expect(urban).toContain('Asphalt (versiegelt)');
    expect(urban).toContain('versiegelt, Wasser fließt ab');
    expect(urban).not.toContain('hs-top-grass)');

    const arena = createSimStateArena(createGridConfig({ nx: 16, ny: 16, dx: 2, nLayers: 6 }));
    applySoilProfileToArena(arena, VALLEY);
    // Two moisture regimes in layer 0 (west half drier) -> mean with a visible min–max range.
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) arena.layerTheta[layerIndex(arena.cellCount, 0, y * 16 + x)] = x < 4 ? 0.12 : 0.4;
    const area = computeColumnProfile(arena, { x0: 0, y0: 0, x1: 7, y1: 7 });
    const areaVm = vmFor(area, 'de');
    expect(areaVm.isArea).toBe(true);
    expect(areaVm.layers[0]!.waterLabel).toMatch(/^\d+ % Wasser \(\d+–\d+ %\)$/);
    const areaSvg = renderToStaticMarkup(createElement(ColumnStackSvg, {
      t: createTranslator('de'), locale: 'de', viewModel: areaVm, trueScale: false, hoverId: 'layer:0', onHover: () => undefined,
    }));
    expect(areaSvg).toContain('hs-iso-whisker');
    expect(areaSvg).toContain('hs-iso-highlight');

    const readable = svgMarkup(snapshotFor(PEAT_MOOR), 'en');
    const exact = svgMarkup(snapshotFor(PEAT_MOOR), 'en', true);
    expect(exact).toContain('is-true-scale');
    expect(exact).not.toBe(readable);
    for (const s of [flooded, urban, areaSvg, readable, exact]) expect(s).not.toMatch(/NaN|undefined|Infinity/);
  });

  it('5. hover captions, EN/DE key parity & cheap redraws for the <= 4 Hz inspection stream', () => {
    const snap = snapshotFor(VALLEY, { waterM: 0.3 });
    const t = createTranslator('de');
    const vm = vmFor(snap, 'de');
    expect(describeColumnHover(vm, null, t)).toContain('Zeige auf eine Schicht');
    expect(describeColumnHover(vm, 'layer:3', t)).toBe('Kies, 1,5 m dick: grobe, runde Steine mit großen Lücken; Wasser läuft sehr schnell durch. 100 % mit Wasser gefüllt.');
    expect(describeColumnHover(vm, 'gw', t)).toContain('Poren');
    expect(describeColumnHover(vm, 'scale', t)).toContain('Skala und Dicken stimmen genau');
    expect(describeColumnHover(vm, 'water', t)).toBe(vm.hints.water);
    expect(Object.keys(deInspector).sort()).toEqual(Object.keys(enInspector).sort());
    for (const m of SOIL_MATERIALS) {
      expect(enInspector).toHaveProperty(`inspect.mat.${m.code}`);
      expect(deInspector).toHaveProperty(`inspect.mat.${m.code}`);
    }

    // Per-update pure pipeline (view model + block layout) for a 10-layer area column stays far
    // below a frame: the <= 4 Hz inspection stream never competes with 60 fps rendering.
    // (Browser render/commit cost is measured live in Chrome; SSR string timing is not a proxy.)
    const ten = snapshotFor([...PEAT_MOOR.slice(0, 5), ...VALLEY.slice(0, 4), L(M.BEDROCK, 3, 1)], { waterM: 0.2, rect: { x0: 0, y0: 0, x1: 9, y1: 9 } });
    expect(ten.layers.length).toBe(10);
    const samples: number[] = [];
    for (let i = 0; i < 41; i++) {
      const t0 = performance.now();
      const v = buildColumnViewModel(ten, 2, i % 2 ? 'de' : 'en', t);
      layoutIsoColumn({ layers: v.layers, surfaceWaterDepthM: v.surfaceWaterDepthM, groundwaterDepthM: v.groundwaterDepthM,
        bedrockDepthM: v.bedrockDepthM, hasSurfaceLabel: true });
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    expect(samples[20]!).toBeLessThan(2);
    expect(svgMarkup(ten, 'de')).toContain('Festgestein');
  });
});
