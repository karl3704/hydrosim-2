import { describe, expect, it } from 'vitest';
import {
  computeCellRootZoneSaturation,
  computeGroundwaterDepth,
  computeRootZoneSaturation,
  evaluateCellGroundwater,
} from '../../src/core/inspect/derivedFields';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { createPresetScenario } from '../../src/presets/presetRegistry';

/** Deterministic LCG so the randomized layer states are reproducible. */
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

describe('Session 25.5: layer-outer derived-field writers are bit-identical to the per-cell kernels', () => {
  it('matches every cell exactly on randomized saturated / perched / dry / zero-thickness columns', () => {
    // 80 × 64 = 5120 cells spans more than one 4096-cell chunk.
    const { arena } = hydrateScenarioToArena(createPresetScenario('pi5-valley-256', { nx: 80, ny: 64, dx: 8 }));
    const rng = makeRng(25_5);
    const n = arena.layerTheta.length;
    for (let i = 0; i < n; i++) {
      const r = rng();
      if (r < 0.05) arena.layerDz[i] = 0;
      else if (r < 0.08) arena.layerDz[i] = rng() * 0.3;
      const phi = arena.layerPorosity[i]!;
      const pick = rng();
      if (pick < 0.4) arena.layerTheta[i] = phi * (0.95 + rng() * 0.06);
      else if (pick < 0.45) arena.layerTheta[i] = phi * 0.95;
      else arena.layerTheta[i] = phi * rng();
    }
    for (const maxDepth of [1.0, 0.35, 3.0]) {
      const root = computeRootZoneSaturation(arena, new Float32Array(arena.cellCount), maxDepth);
      for (let c = 0; c < arena.cellCount; c++) {
        expect(Object.is(root[c], Math.fround(computeCellRootZoneSaturation(arena, c, maxDepth)))).toBe(true);
      }
    }
    const gw = new Float32Array(arena.cellCount);
    const perched = new Uint8Array(arena.cellCount);
    computeGroundwaterDepth(arena, gw, perched);
    let perchedCount = 0;
    let phreaticCount = 0;
    let dryCount = 0;
    for (let c = 0; c < arena.cellCount; c++) {
      const cell = evaluateCellGroundwater(arena, c);
      expect(Object.is(gw[c], Math.fround(cell.depthM))).toBe(true);
      expect(perched[c]).toBe(cell.perched ? 1 : 0);
      if (cell.perched) perchedCount++;
      else if (cell.depthM < 0) dryCount++;
      else phreaticCount++;
    }
    // The randomized state must actually exercise all three branches.
    expect(perchedCount).toBeGreaterThan(0);
    expect(phreaticCount).toBeGreaterThan(0);
    expect(dryCount).toBeGreaterThan(0);
  });
});
