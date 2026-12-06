import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { BuildingFootprintLayer } from '../../src/renderer/buildingFootprintLayer';
import { createTerrainGridMetrics } from '../../src/renderer/terrainMath';
import { type BuildingVisualSpec } from '../../src/renderer/v2Placements';

/** 3 500 OSM-like houses (8–12 vertex outlines) on a 256² × 11 m grid, as in the Elztal/Passau imports. */
function town(count: number): BuildingVisualSpec[] {
  const out: BuildingVisualSpec[] = [];
  for (let i = 0; i < count; i++) {
    const cx = 4 + (i % 60) * 4; const cy = 4 + Math.floor(i / 60) * 4;
    const ox = cx * 11 + 5.5; const oy = cy * 11 + 5.5;
    const r = 5 + (i % 7); const n = 8 + (i % 5);
    const outlineM: Array<readonly [number, number]> = [];
    for (let k = 0; k < n; k++) {
      const a = (k / n) * 2 * Math.PI;
      outlineM.push([ox + r * Math.cos(a) * (k % 2 ? 1 : 0.8), oy + r * Math.sin(a)]);
    }
    out.push({
      id: i + 1, footprintCells: [[cx, cy]], floorElevationM: 100, stories: 2, occupancy: 'residential',
      structuralState: 'intact', outlineM, heightM: 6 + (i % 9),
    });
  }
  return out;
}

const yieldToRunner = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('Session 28.2 — real building shapes stay cheap with 3 500 buildings', () => {
  it('builds once in well under a second; a cellar-only update costs < 5 ms; one state change < 60 ms', async () => {
    const metrics = createTerrainGridMetrics(256, 256, 11);
    const elevation = new Float32Array(256 * 256).fill(100);
    const buildings = town(3500);
    const layer = new BuildingFootprintLayer(new THREE.Group());

    let t0 = performance.now();
    const first = layer.update(elevation, metrics, buildings, null);
    const buildMs = performance.now() - t0;
    expect(first.intact).toBe(3500);
    await yieldToRunner();

    const median = async (fn: () => void): Promise<number> => {
      const s: number[] = [];
      for (let i = 0; i < 7; i++) { t0 = performance.now(); fn(); s.push(performance.now() - t0); await yieldToRunner(); }
      return s.sort((a, b) => a - b)[3]!;
    };
    const cellarOnly = await median(() => { layer.update(elevation, metrics, buildings.map((b) => ({ ...b })), null); });
    let flip = false;
    const oneChange = await median(() => {
      flip = !flip;
      layer.update(elevation, metrics, buildings.map((b) => (b.id === 42 && flip ? { ...b, structuralState: 'damaged' as const } : b)), null);
    });
    layer.dispose();
    console.warn(`[perf] 3 500 building shapes: first build ${buildMs.toFixed(1)} ms, unchanged update ${cellarOnly.toFixed(2)} ms, one state change ${oneChange.toFixed(1)} ms`);
    expect(buildMs).toBeLessThan(1000);
    expect(cellarOnly).toBeLessThan(5);
    expect(oneChange).toBeLessThan(60);
  });
});
