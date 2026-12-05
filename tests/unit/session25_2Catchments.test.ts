import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createTranslator } from '../../src/i18n/i18n';
import { deCatchment } from '../../src/i18n/deCatchment';
import { enCatchment } from '../../src/i18n/enCatchment';
import { HELP_ENTRIES } from '../../src/ui/help/helpEntries';
import { CatchmentOptions } from '../../src/ui/panels/CatchmentOptions';
import { partTouchesMask, type OpenDataCatchmentState } from '../../src/ui/panels/useOpenDataCatchment';
import { en } from '../../src/i18n/en';
import { de } from '../../src/i18n/de';
import { SimEngine } from '../../src/core/engine/simEngine';
import { barrierXIndex, barrierYIndex } from '../../src/core/state/arena';
import { DOMAIN_WALL_CREST } from '../../src/core/state/domainMask';
import {
  buildFlowGrid,
  d8FlowDirections,
  FILL_EPSILON_M,
  fillDepressions,
  NO_FLOW,
  receiverOf,
  snapToDrawnStream,
  snapToStream,
  upstreamMask,
} from '../../src/io/openData/catchmentDelineation';
import { applyCatchmentToScenario, computeCatchmentOutlet } from '../../src/io/openData/catchmentOutlet';
import {
  brushMask,
  maskFromSubCatchments,
  NO_SUB_CATCHMENT,
  neighbourSubCatchments,
  partitionSubCatchments,
  resampleMask,
} from '../../src/io/openData/subCatchments';
import { deserializeScenario, extractScenarioFromArena, serializeScenario, validateScenarioFileV1 } from '../../src/io/scenarioCodec';
import { encodeFloat32Base64 } from '../../src/io/rasterEncoding';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { type ScenarioFileV1 } from '../../src/io/scenarioTypes';
import { buildBlankScenario } from '../../src/presets/blankScenario';

/**
 * Synthetic landscape: a main valley running south along x = 20 joined by a tributary from the east at y = 30,
 * a closed pit at (8, 10), and a rim three cells inside the border (with a gap where the river leaves in the south)
 * so no upstream catchment reaches the map edge.
 */
function valley(nx = 48, ny = 64): Float32Array {
  const z = new Float32Array(nx * ny);
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      let v = 100 - y * 0.5 + Math.abs(x - 20) * 0.8;
      if (x > 20 && y < 30) v = Math.min(v, 100 - y * 0.5 + Math.abs(y - 30) * 0.8 + (x - 20) * 0.2 + 2);
      const dEdge = Math.min(x, y, nx - 1 - x, ny - 1 - y);
      const gap = y > ny / 2 && Math.abs(x - 20) <= 3; // the river leaves through a gap in the southern rim
      if (!gap) v += 30 * Math.max(0, 1 - Math.abs(dEdge - 3) / 3);
      z[y * nx + x] = v;
    }
  }
  z[10 * nx + 8] = z[10 * nx + 8]! - 5; // closed pit
  return z;
}

describe('Session 25.2 (a): delineation pipeline', () => {
  it('fills pits to their spill level and leaves every interior cell a strictly lower neighbour', () => {
    const nx = 48; const ny = 64; const z = valley(nx, ny);
    const f = fillDepressions(z, nx, ny);
    expect(f[10 * nx + 8]!).toBeGreaterThan(z[10 * nx + 8]! + 3);
    for (let i = 0; i < z.length; i++) expect(f[i]!).toBeGreaterThanOrEqual(z[i]! - 1e-9);
    const dir = d8FlowDirections(f, nx, ny);
    for (let y = 1; y < ny - 1; y++) for (let x = 1; x < nx - 1; x++) expect(dir[y * nx + x]).not.toBe(NO_FLOW);
  });

  it('resolves flat areas with an invisible ε gradient', () => {
    const nx = 20; const ny = 20; const z = new Float32Array(nx * ny).fill(5);
    const g = buildFlowGrid(z, nx, ny);
    let maxRaise = 0;
    for (let i = 0; i < z.length; i++) maxRaise = Math.max(maxRaise, g.filled[i]! - 5);
    expect(maxRaise).toBeLessThan(20 * FILL_EPSILON_M);
    expect(g.acc.reduce((a, b) => Math.max(a, b), 0)).toBeGreaterThan(1);
  });

  it('accumulates every cell exactly once and orders donors before receivers', () => {
    const nx = 48; const ny = 64; const g = buildFlowGrid(valley(nx, ny), nx, ny);
    const pos = new Int32Array(nx * ny);
    g.order.forEach((c, k) => { pos[c] = k; });
    let offGrid = 0;
    for (let i = 0; i < nx * ny; i++) {
      const r = receiverOf(g.dir, nx, i);
      if (r < 0) offGrid += g.acc[i]!;
      else expect(pos[i]!).toBeLessThan(pos[r]!);
    }
    expect(offGrid).toBe(nx * ny);
  });

  it('Session 25.4: only sub-catchments that touch the area can join (no closed islands)', () => {
    const nx = 4; const ny = 3;
    // Labels: part 0 = left column, part 1 = middle, part 2 = right column.
    const labels = Int32Array.from([0, 1, 1, 2, 0, 1, 1, 2, 0, 1, 1, 2]);
    const mask = Uint8Array.from(labels, (l) => (l === 0 ? 1 : 0));
    expect(partTouchesMask(labels, 1, mask, nx, ny)).toBe(true);
    expect(partTouchesMask(labels, 2, mask, nx, ny)).toBe(false);
    expect(en['panel.catchment.hint.notTouching'].length).toBeGreaterThan(20);
    expect(de['panel.catchment.hint.notTouching'].length).toBeGreaterThan(20);
  });

  it('Session 25.4: a click that misses the drawn stream by a few cells still lands on it (forgiving outlet pick)', () => {
    const nx = 48; const ny = 64; const g = buildFlowGrid(valley(nx, ny), nx, ny);
    const streamCells = 30;
    // 7 cells east of the main river (x = 20), below the tributary: the old 3-cell snap stays on the hillslope.
    const plain = snapToStream(g, 27, 50, 3);
    expect(g.acc[plain]!).toBeLessThan(streamCells);
    const forgiving = snapToDrawnStream(g, 27, 50, streamCells, 10, 3);
    expect(forgiving % nx).toBe(20);
    expect(g.acc[forgiving]!).toBeGreaterThanOrEqual(streamCells);
    // A click right on the tributary keeps the tributary (never jumps to the bigger main river).
    const onTrib = snapToDrawnStream(g, 32, 30, streamCells, 10, 3);
    expect(Math.abs(Math.floor(onTrib / nx) - 30)).toBeLessThanOrEqual(3);
    expect(onTrib % nx).toBeGreaterThan(24);
    // Far from any stream: no jump beyond the search radius.
    const far = snapToDrawnStream(g, 40, 5, streamCells, 4, 3);
    expect(Math.hypot((far % nx) - 40, Math.floor(far / nx) - 5)).toBeLessThanOrEqual(4.5);
  });

  it('snaps a click near the river onto the stream and delineates the upstream catchment', () => {
    const nx = 48; const ny = 64; const g = buildFlowGrid(valley(nx, ny), nx, ny);
    const outlet = snapToStream(g, 23, 58, 4);
    expect(outlet % nx).toBe(20);
    const mask = upstreamMask(g, outlet);
    const cells = mask.reduce((a, b) => a + b, 0);
    expect(cells).toBe(g.acc[outlet]);
    expect(mask[10 * nx + 20]).toBe(1); // upstream main valley
    expect(mask[20 * nx + 35]).toBe(1); // tributary
    expect(mask[62 * nx + 20]).toBe(0); // downstream of the outlet
  });
});

describe('Session 25.2 (b): computed sub-catchments', () => {
  it('cuts the network at confluences, labels every draining cell, and supports merge, brush and resample', () => {
    const nx = 48; const ny = 64; const g = buildFlowGrid(valley(nx, ny), nx, ny);
    const part = partitionSubCatchments(g, 40);
    expect(part.count).toBeGreaterThanOrEqual(3); // upper main valley, tributary, lower main valley (+ edge links)
    let labelled = 0;
    for (let i = 0; i < nx * ny; i++) if (part.labels[i] !== NO_SUB_CATCHMENT) labelled++;
    expect(labelled).toBe(part.sizes.reduce((a, b) => a + b, 0));
    const upper = part.labels[26 * nx + 20]!; const lower = part.labels[36 * nx + 20]!;
    expect(upper).not.toBe(lower);
    expect(neighbourSubCatchments(part, nx, lower).has(upper)).toBe(true);
    const merged = maskFromSubCatchments(part, new Set([upper, lower]));
    expect(merged.reduce((a, b) => a + b, 0)).toBe(part.sizes[upper]! + part.sizes[lower]!);
    const grown = brushMask(merged, nx, ny, 2, 2, 1.5, 1);
    expect(grown[2 * nx + 2]).toBe(1);
    const shrunk = brushMask(grown, nx, ny, 2, 2, 1.5, 0);
    expect(shrunk[2 * nx + 2]).toBe(0);
    const coarse = resampleMask(merged, nx, ny, 24, 32);
    expect(coarse.reduce((a, b) => a + b, 0)).toBeGreaterThan(0.2 * merged.reduce((a, b) => a + b, 0));
  });
});

function scenarioWithTerrain(z: Float32Array, nx: number, ny: number): ScenarioFileV1 {
  const base = buildBlankScenario({ widthM: nx * 4, lengthM: ny * 4, cellSizeM: 4, terrain: 'tilted' });
  expect(base.grid.nx).toBe(nx); expect(base.grid.ny).toBe(ny);
  return { ...base, rasters: { ...base.rasters, elevationB64: encodeFloat32Base64(z) } };
}

describe('Session 25.2 (c): divide = wall, outlet = free outfall, automatic gauge', () => {
  const nx = 48; const ny = 64;
  const z = valley(nx, ny);
  const g = buildFlowGrid(z, nx, ny);
  const outlet = snapToStream(g, 20, 56, 2);
  const mask = upstreamMask(g, outlet);
  const out = computeCatchmentOutlet(g, mask);

  it('finds the main exit at the clicked outlet, opens only cells next to it, and places a gauge there', () => {
    expect(out.mainExit).toBe(outlet);
    expect(out.outletCells.length).toBeGreaterThan(0);
    expect(out.outletCells.length).toBeLessThan(12);
    for (const c of out.outletCells) {
      expect(mask[c]).toBe(0);
      expect(Math.abs((c % nx) - 20)).toBeLessThanOrEqual(3);
      expect(Math.abs(Math.floor(c / nx) - Math.floor(outlet / nx))).toBeLessThanOrEqual(3);
    }
    expect(out.gauge?.id).toBe('catchment-outlet');
    expect(out.gauge?.labelKey).toBe('gauge.catchmentOutlet');
  });

  it('builds a valid scenario: wall faces on the divide, open faces at the outlet, round-trips through JSON + arena', () => {
    const s = applyCatchmentToScenario(scenarioWithTerrain(z, nx, ny), mask, out);
    expect(() => validateScenarioFileV1(s)).not.toThrow();
    expect(s.domain?.edge).toBe('wall');
    expect(s.domain?.outletCells).toEqual(out.outletCells);
    expect(s.gauges[0]?.id).toBe('catchment-outlet');
    const back = deserializeScenario(serializeScenario(s));
    const arena = hydrateScenarioToArena(back).arena;
    const st = arena.domain.state!;
    expect(Array.from(st.outletCells)).toEqual(out.outletCells);
    for (const c of out.outletCells) expect(Array.from(st.drainCells)).toContain(c);
    // A face between an outlet cell and the map is open; a face on the divide is a wall.
    const oc = out.outletCells[0]!; const ox = oc % nx; const oy = Math.floor(oc / nx);
    const faces = [
      mask[oc - 1] === 1 ? arena.barrierX[barrierXIndex(nx, ox, oy)] : null,
      mask[oc + 1] === 1 ? arena.barrierX[barrierXIndex(nx, ox + 1, oy)] : null,
      mask[oc - nx] === 1 ? arena.barrierY[barrierYIndex(nx, ox, oy)] : null,
      mask[oc + nx] === 1 ? arena.barrierY[barrierYIndex(nx, ox, oy + 1)] : null,
    ].filter((v) => v !== null);
    expect(faces.length).toBeGreaterThan(0);
    for (const v of faces) expect(v).not.toBe(DOMAIN_WALL_CREST);
    expect(Array.from(arena.barrierX).filter((v) => v === DOMAIN_WALL_CREST).length).toBeGreaterThan(20);
    const extracted = extractScenarioFromArena(arena, { ...back });
    expect(extracted.domain).toEqual(s.domain);
  });

  it('drains water through the outlet only, keeps mass balance closed and the gauge reads outflow', () => {
    expect(out.borderCells).toBe(0);
    const s = applyCatchmentToScenario(scenarioWithTerrain(z, nx, ny), mask, out);
    const arena = hydrateScenarioToArena(s).arena;
    for (let i = 0; i < arena.cellCount; i++) if (mask[i] === 1) arena.h[i] = 0.2;
    const engine = new SimEngine({ arena, boundaries: s.boundaries, gauges: s.gauges, enableSubsurface: false });
    engine.advance(120);
    const mb = engine.getTelemetry().massBalance;
    const stats = engine.getGaugeStats()[0]!;
    expect(mb.relativeError).toBeLessThan(1e-6);
    expect(mb.cumOutflowM3).toBeGreaterThan(0.05 * mb.initialStorageM3);
    expect(stats.peakDischargeM3s).toBeGreaterThan(0);
    // Everything that left went through the outlet transect (gauge volume ≈ booked outflow).
    expect(Math.abs(stats.cumVolumeM3 - mb.cumOutflowM3)).toBeLessThan(0.05 * mb.cumOutflowM3);
    // Nothing sits outside the catchment except in the drained outlet cells.
    for (let i = 0; i < arena.cellCount; i++) if (mask[i] === 0) expect(arena.h[i]).toBe(0);
  });

  it('rejects outlet cells that are inside, far from the map, duplicated, or used with an outfall edge', () => {
    const s = applyCatchmentToScenario(scenarioWithTerrain(z, nx, ny), mask, out);
    const d = s.domain!;
    const bad = (domain: unknown): (() => void) => () => validateScenarioFileV1({ ...s, domain });
    const insideCell = outlet;
    expect(bad({ ...d, outletCells: [insideCell] })).toThrow(/outside cell touching/);
    expect(bad({ ...d, outletCells: [0] })).toThrow(/outside cell touching/);
    expect(bad({ ...d, outletCells: [d.outletCells![0], d.outletCells![0]] })).toThrow(/twice/);
    expect(bad({ ...d, edge: 'outfall' })).toThrow(/wall/);
    expect(bad({ ...d, outletCells: [1.5] })).toThrow(/outside the grid/);
    expect(bad({ ...d, outletCells: 'x' })).toThrow(TypeError);
  });
});

describe('Session 25.2 (d): UI texts, help entry and honest options', () => {
  it('has identical, non-empty catchment keys in EN and DE including the uncertainty note', () => {
    expect(Object.keys(deCatchment).sort()).toEqual(Object.keys(enCatchment).sort());
    for (const v of [...Object.values(enCatchment), ...Object.values(deCatchment)]) expect(v.trim().length).toBeGreaterThan(0);
    expect(enCatchment['panel.catchment.uncertain']).toMatch(/flat land.*embankments.*karst.*towns/);
    expect(deCatchment['panel.catchment.uncertain']).toMatch(/Flachland.*Straßendämmen.*Karst.*Städten/);
  });

  it('lists the catchment entry point in the help sheet under Map', () => {
    const entry = HELP_ENTRIES.find((e) => e.id === 'catchment');
    expect(entry?.group).toBe('map');
    expect(entry?.tab).toBe('scenarios');
    expect(entry?.selector).toBe('[data-find="catchment"]');
  });

  it('renders sub-catchment switch + slider and a greyed-out official-boundaries switch with an honest hint', () => {
    const nx = 48; const ny = 64; const g = buildFlowGrid(valley(nx, ny), nx, ny);
    const state = {
      flow: g, computing: false, mask: null, outlet: null, cellAreaKm2: 16e-6, tool: 'pieces', subOn: true,
      thresholdKm2: 0.001, partition: partitionSubCatchments(g, 60), problem: null, notTouching: false,
      official: { region: null, on: false, status: 'idle', failure: null, partCount: 0, truncated: false }, setOfficialOn: () => {},
      setTool: () => {}, setSubOn: () => {}, setThresholdKm2: () => {}, pointAt: () => {}, clear: () => {}, wrap: (b) => b,
    } as OpenDataCatchmentState;
    for (const locale of ['en', 'de'] as const) {
      // Outside the USA and Baden-Württemberg the switch stays greyed with an honest hint (Session 26).
      const html = renderToStaticMarkup(createElement(CatchmentOptions, { t: createTranslator(locale), locale, state }));
      expect(html).toContain('type="range"');
      expect(html).toMatch(/<input type="checkbox" disabled=""/);
      expect(html).toContain(locale === 'en' ? 'Official boundaries' : 'Amtliche Grenzen');
    }
  });
});
