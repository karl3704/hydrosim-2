import { describe, expect, it } from 'vitest';
import { computeBedrockDepth, computeGroundwaterDepth, computeRootZoneSaturation } from '../../src/core/inspect/derivedFields';
import { hydrateScenarioToArena } from '../../src/io/scenarioHydrate';
import { createPresetScenario } from '../../src/presets/presetRegistry';

// Wall-clock check, so it lives in the perf suite (run without file parallelism) instead of the parallel unit run.
describe('Derived fields performance (moved from Session 21.4 unit suite)', () => {
  it('Derived fields performance: 256² × 6 layers runs < 3 ms in Node', () => {
    const { arena } = hydrateScenarioToArena(createPresetScenario('pi5-valley-256'));
    const outRoot = new Float32Array(arena.cellCount);
    const outGw = new Float32Array(arena.cellCount);
    const outBr = new Float32Array(arena.cellCount);
    for (let i = 0; i < 3; i++) {
      computeRootZoneSaturation(arena, outRoot);
      computeGroundwaterDepth(arena, outGw);
      computeBedrockDepth(arena, outBr);
    }
    const bench = (fn: () => void): number => {
      const samples: number[] = [];
      for (let i = 0; i < 7; i++) {
        const t0 = performance.now();
        fn();
        samples.push(performance.now() - t0);
      }
      samples.sort((a, b) => a - b);
      return samples[Math.floor(samples.length / 2)]!;
    };
    expect(bench(() => computeRootZoneSaturation(arena, outRoot))).toBeLessThan(3.0);
    expect(bench(() => computeGroundwaterDepth(arena, outGw))).toBeLessThan(3.0);
    expect(bench(() => computeBedrockDepth(arena, outBr))).toBeLessThan(3.0);
  });
});
