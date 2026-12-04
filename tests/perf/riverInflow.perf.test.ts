import { describe, expect, it } from 'vitest';
import { buildFlowGrid, upstreamMask } from '../../src/io/openData/catchmentDelineation';
import { findEdgeCrossings } from '../../src/io/openData/riverEntries';
import { planRivers } from '../../src/io/openData/riverInflowPlan';
import { buildUpstreamDem } from '../../src/io/openData/upstreamDem';

/** Rough terrain with valleys, ridges and many small pits. */
function terrain(n: number): Float32Array {
  const z = new Float32Array(n * n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const u = x / n; const v = y / n;
    z[y * n + x] = 300 - 120 * v + 40 * Math.sin(9 * u) * Math.cos(7 * v) + 15 * Math.abs(Math.sin(31 * u + 17 * v))
      + ((x * 7919 + y * 104729) % 13) * 0.05;
  }
  return z;
}

describe('Session 25.3 — river inflow planning speed (once per download / grid size in the online-map preview)', () => {
  it('delineates the widest overview (6×6 tiles) and plans edge and wall entries on a 1024² map in time', () => {
    const big = 1536;
    const t0 = performance.now();
    const up = buildUpstreamDem(terrain(big), big, big, { west: 9, east: 11, south: 49.4, north: 50.6 }, 10, 'wide');
    const map = { west: 9.8, east: 10.1, south: 49.9, north: 50.1 };
    const crossings = findEdgeCrossings(up, map, 1);
    const t1 = performance.now();
    const n = 1024; const flow = buildFlowGrid(terrain(n), n, n);
    let best = 0;
    for (let i = 0; i < flow.acc.length; i++) if (flow.acc[i]! > flow.acc[best]!) best = i;
    const mask = upstreamMask(flow, best);
    const t2 = performance.now();
    const plan = planRivers({ flow, fineBbox: map, dxM: 20, overview: up, mask, catchmentMainExit: best });
    const t3 = performance.now();
    console.warn(`[perf] overview 1536² + crossings ${(t1 - t0).toFixed(0)} ms (${crossings.length}), plan ${(t3 - t2).toFixed(0)} ms (${plan.inflows.length} inflows)`);
    // Generous bounds for Pi 5 class hosts; never raised to make a run pass.
    expect(t1 - t0).toBeLessThan(6000);
    expect(t3 - t2).toBeLessThan(3000);
  }, 60_000);
});
