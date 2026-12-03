import { describe, expect, it } from 'vitest';
import { de } from '../../src/i18n/de';
import { en } from '../../src/i18n/en';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { createPresetScenario } from '../../src/presets/presetRegistry';
import { smoothValleyElevation, valleyCenterV } from '../../src/presets/scenarios/alpineTerrain';
import { formatDischarge, formatFixedLocale } from '../../src/ui/formatters';

/** Regressions for Review #6 (Session 20.9 Chrome realism audit). */
describe('Review #6 (Session 20.9) Chrome realism audit regressions', () => {
  it('P1-2: alpine hamlet houses sit on gently graded fan pads, not inside deep rectangular pits', () => {
    const scen = createPresetScenario('alpine-rain-on-snow');
    const { arena } = hydrateScenarioToArena(scen);
    const { nx, ny } = arena.config;
    const buildings = scen.v2Data!.buildings;
    expect(buildings.length).toBe(4);

    for (const b of buildings) {
      const xs = b.footprintCells.map(([x]) => x);
      const ys = b.footprintCells.map(([, y]) => y);
      const x0 = Math.min(...xs); const x1 = Math.max(...xs);
      const y0 = Math.min(...ys); const y1 = Math.max(...ys);
      // Ring 3..6 cells (6..12 m) around the footprint: the former pits had 20-100 m walls here.
      let maxRise = 0;
      for (let y = Math.max(0, y0 - 6); y <= Math.min(ny - 1, y1 + 6); y++) {
        for (let x = Math.max(0, x0 - 6); x <= Math.min(nx - 1, x1 + 6); x++) {
          const ring = Math.max(x0 - x, x - x1, y0 - y, y - y1);
          if (ring < 3) continue;
          maxRise = Math.max(maxRise, arena.z[y * nx + x]! - b.floorElevationM);
        }
      }
      // Only the natural valley flank may rise nearby; the former pit walls rose 20-100 m within 12 m.
      expect(maxRise).toBeLessThan(15);

      // Grading depth under the house vs. the natural (smooth) fan surface: former pits cut 20-100 m.
      let maxCut = 0;
      for (const [x, y] of b.footprintCells) {
        const u = x / (nx - 1);
        const v = y / (ny - 1);
        const natural = smoothValleyElevation(u, Math.abs(v - valleyCenterV(u)));
        maxCut = Math.max(maxCut, natural - arena.z[y * nx + x]!);
      }
      expect(maxCut).toBeLessThan(5);

      // Still a flood-exposed alluvial-fan hamlet: floor a few metres above the local torrent bed.
      const col = Math.round((x0 + x1) / 2);
      let bed = Infinity;
      for (let y = 0; y < ny; y++) bed = Math.min(bed, arena.z[y * nx + col]!);
      const aboveBed = b.floorElevationM - bed;
      expect(aboveBed).toBeGreaterThan(1.5);
      expect(aboveBed).toBeLessThan(12);
    }
  });

  it('P2-1: never renders tiny negative gauge noise as "-0.000 m³/s"', () => {
    expect(formatDischarge(-1e-9, 'de')).toBe('0,000 m³/s');
    expect(formatDischarge(-0, 'en')).toBe('0.000 m³/s');
    expect(formatFixedLocale(-0.0004, 3, 'en')).toBe('0.000');
    expect(formatFixedLocale(-0.0006, 3, 'en')).toBe('-0.001');
    expect(formatDischarge(-2.5, 'en')).toBe('-2.50 m³/s');
  });

  it('P2-2: tutorial landscape.3 names the exact land-cover option shown in the dropdown (EN/DE)', () => {
    expect(de['tutorial.step.landscape.3']).toContain(de['veg.urban']);
    expect(de['tutorial.step.landscape.3']).toContain(de['editor.param.landuse']);
    expect(en['tutorial.step.landscape.3']).toContain(en['veg.urban']);
    expect(en['tutorial.step.landscape.3']).toContain(en['editor.param.landuse']);
  });
});
