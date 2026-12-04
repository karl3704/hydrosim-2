import { describe, expect, it } from 'vitest';
import { buildFlowGrid, upstreamMask } from '../../src/io/openData/catchmentDelineation';
import { computeCatchmentOutlet } from '../../src/io/openData/catchmentOutlet';
import { partitionSubCatchments } from '../../src/io/openData/subCatchments';

/** Rough terrain with valleys, ridges and many small pits (worst case for the priority queue). */
function terrain(n: number): Float32Array {
  const z = new Float32Array(n * n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const u = x / n; const v = y / n;
    z[y * n + x] = 300 - 120 * v + 40 * Math.sin(9 * u) * Math.cos(7 * v) + 15 * Math.abs(Math.sin(31 * u + 17 * v))
      + ((x * 7919 + y * 104729) % 13) * 0.05;
  }
  return z;
}

describe('Session 25.2 — catchment delineation speed (runs once per grid size in the online-map preview)', () => {
  it('delineates a 1024² map, its largest catchment and sub-catchments fast enough for an interactive preview', () => {
    const n = 1024; const z = terrain(n);
    const t0 = performance.now();
    const g = buildFlowGrid(z, n, n);
    const t1 = performance.now();
    let best = 0;
    for (let i = 0; i < g.acc.length; i++) if (g.acc[i]! > g.acc[best]!) best = i;
    computeCatchmentOutlet(g, upstreamMask(g, best));
    partitionSubCatchments(g, 2000);
    const t2 = performance.now();
    console.warn(`[perf] 1024² delineation ${(t1 - t0).toFixed(0)} ms, catchment+outlet+partition ${(t2 - t1).toFixed(0)} ms`);
    // Measured ≈ 0.3 s in total on the Snapdragon dev laptop (battery); generous bound for Pi 5 class CI hosts.
    expect(t1 - t0).toBeLessThan(3000);
    expect(t2 - t1).toBeLessThan(1500);
  }, 30_000);
});
