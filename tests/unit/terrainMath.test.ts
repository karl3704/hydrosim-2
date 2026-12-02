import { describe, expect, it } from 'vitest';
import {
  buildChunkGridIndices,
  computeChunkPartitions,
  selectChunkLod,
  updateChunkVerticalBounds,
} from '../../src/renderer/terrainChunks';
import {
  applySurfaceMoistureDarkening,
  bakeTerrainBaseColorRgba,
  cellToWorldXZ,
  computeAnalyticalNormal,
  computeTerrainSplatRgb,
  createTerrainGridMetrics,
  sampleElevationBilinear,
  worldXZToCell,
} from '../../src/renderer/terrainMath';
import { intersectRayAabb, raycastHeightfieldCell } from '../../src/renderer/terrainRaycast';
import { QUALITY_PRESETS } from '../../src/renderer/rendererContracts';

describe('terrainMath — coordinates, normals, and splatting', () => {
  it('roundtrips cellToWorldXZ and worldXZToCell across corners and rejects out-of-bounds', () => {
    const metrics = createTerrainGridMetrics(256, 256, 2);
    for (const [cx, cy] of [
      [0, 0],
      [255, 0],
      [0, 255],
      [255, 255],
      [127, 128],
    ] as const) {
      const [wx, wz] = cellToWorldXZ(metrics, cx, cy);
      expect(worldXZToCell(metrics, wx, wz)).toEqual([cx, cy]);
    }
    expect(worldXZToCell(metrics, -metrics.halfW - 0.01, 0)).toBeNull();
    expect(worldXZToCell(metrics, metrics.halfW + 0.01, 0)).toBeNull();
    expect(worldXZToCell(metrics, 0, -metrics.halfD - 0.01)).toBeNull();
    expect(worldXZToCell(metrics, 0, metrics.halfD + 0.01)).toBeNull();
  });

  it('samples bilinear elevations accurately at cell centers and midpoints on a tilted plane', () => {
    const nx = 16;
    const ny = 16;
    const dx = 2;
    const metrics = createTerrainGridMetrics(nx, ny, dx);
    const z = new Float32Array(nx * ny);
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        z[y * nx + x] = 5 + 0.4 * x + 0.2 * y;
      }
    }

    const [wx5, wz7] = cellToWorldXZ(metrics, 5, 7);
    expect(sampleElevationBilinear(z, metrics, wx5, wz7)).toBeCloseTo(5 + 0.4 * 5 + 0.2 * 7, 5);

    const [wx6, wz8] = cellToWorldXZ(metrics, 6, 8);
    expect(sampleElevationBilinear(z, metrics, 0.5 * (wx5 + wx6), 0.5 * (wz7 + wz8))).toBeCloseTo(
      5 + 0.4 * 5.5 + 0.2 * 7.5,
      5,
    );
  });

  it('computes exact unit-length analytical normals on flat, sloped, and border cells', () => {
    const nx = 16;
    const ny = 16;
    const dx = 2;
    const flat = new Float32Array(nx * ny).fill(12);
    expect(computeAnalyticalNormal(flat, nx, ny, dx, 8, 8)).toEqual([0, 1, 0]);

    // Plane z(wx, wz) = 0.5 * wx - 0.25 * wz => dz/dx = 0.5, dz/dz = -0.25
    const sloped = new Float32Array(nx * ny);
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        sloped[y * nx + x] = 0.5 * (x * dx) - 0.25 * (y * dx);
      }
    }
    const invLen = 1 / Math.hypot(-0.5, 1, 0.25);
    const expected = [-0.5 * invLen, invLen, 0.25 * invLen];

    for (const [cx, cy] of [
      [8, 8],
      [0, 0],
      [nx - 1, ny - 1],
    ] as const) {
      const n = computeAnalyticalNormal(sloped, nx, ny, dx, cx, cy);
      expect(Math.hypot(n[0], n[1], n[2])).toBeCloseTo(1, 6);
      expect(n[0]).toBeCloseTo(expected[0]!, 5);
      expect(n[1]).toBeCloseTo(expected[1]!, 5);
      expect(n[2]).toBeCloseTo(expected[2]!, 5);
    }
  });

  it('splats steep slopes toward exposed rock and darkens wet soil monotonically', () => {
    const flatForest = computeTerrainSplatRgb(5, 1.0, 10, 0, 50);
    const cliffForest = computeTerrainSplatRgb(5, 0.5, 10, 0, 50);
    // Flat forest has noticeably higher green dominance than steep rock cliff
    expect(flatForest[1] - flatForest[0]).toBeGreaterThan(cliffForest[1] - cliffForest[0]);

    const dry = applySurfaceMoistureDarkening(flatForest, 0);
    const damp = applySurfaceMoistureDarkening(flatForest, 0.5);
    const saturated = applySurfaceMoistureDarkening(flatForest, 1.0);
    const luma = (c: readonly [number, number, number]) => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
    expect(luma(dry)).toBeGreaterThan(luma(damp));
    expect(luma(damp)).toBeGreaterThan(luma(saturated));

    const metrics = createTerrainGridMetrics(8, 8, 2);
    const z = new Float32Array(64).map((_, i) => i * 0.5);
    const lu = new Uint8Array(64).fill(2);
    const out = new Uint8Array(64 * 4);
    const range = bakeTerrainBaseColorRgba(z, lu, metrics, out);
    expect(range.minZ).toBeCloseTo(0, 5);
    expect(range.maxZ).toBeCloseTo(31.5, 5);
    expect(out[3]).toBeGreaterThan(0);
  });
});

describe('terrainChunks — partitioning, watertight CCW LOD indices, and raycasting', () => {
  it('partitions 256x256 into 16 seam-sharing chunks and 16x16 into 1 chunk', () => {
    const m256 = createTerrainGridMetrics(256, 256, 2);
    const chunks256 = computeChunkPartitions(m256, 64);
    expect(chunks256).toHaveLength(16);
    expect(chunks256[0]!.x0).toBe(0);
    expect(chunks256[0]!.x1).toBe(64);
    expect(chunks256[1]!.x0).toBe(64); // Exact shared seam column
    expect(chunks256[3]!.x1).toBe(255);
    expect(chunks256[15]!.y1).toBe(255);

    const m16 = createTerrainGridMetrics(16, 16, 2);
    const chunks16 = computeChunkPartitions(m16, 64);
    expect(chunks16).toHaveLength(1);
    expect(chunks16[0]!.x1).toBe(15);
    expect(chunks16[0]!.y1).toBe(15);
  });

  it('builds watertight CCW (+Y up) triangle indices across LOD 0/1/2 even for odd edge intervals', () => {
    // 64 vertices => 63 intervals (last edge chunk of 256x256)
    const cols = 64;
    const rows = 64;
    const lod0 = buildChunkGridIndices(cols, rows, 1);
    const lod1 = buildChunkGridIndices(cols, rows, 2);
    const lod2 = buildChunkGridIndices(cols, rows, 4);

    expect(lod0.length).toBe(63 * 63 * 6);
    expect(lod1.length).toBeLessThan(lod0.length);
    expect(lod2.length).toBeLessThan(lod1.length);

    for (const idxBuf of [lod0, lod1, lod2]) {
      let maxColSeen = 0;
      let maxRowSeen = 0;
      for (let t = 0; t < idxBuf.length; t += 3) {
        const i0 = idxBuf[t]!;
        const i1 = idxBuf[t + 1]!;
        const i2 = idxBuf[t + 2]!;
        const x0 = i0 % cols;
        const z0 = Math.floor(i0 / cols);
        const x1 = i1 % cols;
        const z1 = Math.floor(i1 / cols);
        const x2 = i2 % cols;
        const z2 = Math.floor(i2 / cols);
        maxColSeen = Math.max(maxColSeen, x0, x1, x2);
        maxRowSeen = Math.max(maxRowSeen, z0, z1, z2);
        // Cross product Y component of (p1 - p0) x (p2 - p0) in XZ plane (+Y up):
        // y = (z1 - z0)*(x2 - x0) - (x1 - x0)*(z2 - z0) > 0 for CCW front face
        const crossY = (z1 - z0) * (x2 - x0) - (x1 - x0) * (z2 - z0);
        expect(crossY).toBeGreaterThan(0);
      }
      expect(maxColSeen).toBe(cols - 1);
      expect(maxRowSeen).toBe(rows - 1);
    }
  });

  it('selects coarser LODs sooner on pi5 than high quality preset', () => {
    const span = 128;
    const dist = 250; // ~1.95 * span -> pi5: LOD 1, balanced: LOD 0, high: LOD 0
    expect(selectChunkLod(dist, span, QUALITY_PRESETS.pi5.lodDistanceMultipliers)).toBe(1);
    expect(selectChunkLod(dist, span, QUALITY_PRESETS.high.lodDistanceMultipliers)).toBe(0);
    expect(selectChunkLod(1000, span, QUALITY_PRESETS.high.lodDistanceMultipliers)).toBe(2);
  });

  it('raycasts exact cells on hills, handles front-ridge occlusion, and returns null on misses', () => {
    const nx = 32;
    const ny = 32;
    const dx = 2;
    const metrics = createTerrainGridMetrics(nx, ny, dx);
    const z = new Float32Array(nx * ny);
    // Create a ridge peaking at x = 10 (height 20 m) and valley behind at x = 22 (height 2 m)
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const dRidge = (x - 10) / 3;
        z[y * nx + x] = 2 + 18 * Math.exp(-dRidge * dRidge);
      }
    }
    const chunks = computeChunkPartitions(metrics, 16);
    updateChunkVerticalBounds(chunks, z, metrics);

    // 1. Vertical ray directly above cell (22, 14)
    const [wx22, wz14] = cellToWorldXZ(metrics, 22, 14);
    const verticalHit = raycastHeightfieldCell([wx22, 80, wz14], [0, -1, 0], z, metrics, chunks);
    expect(verticalHit).not.toBeNull();
    expect(verticalHit!.cell).toEqual([22, 14]);
    expect(verticalHit!.point[1]).toBeCloseTo(z[14 * nx + 22]!, 2);

    // 2. Shallow oblique ray from West side aimed toward the valley behind the ridge must hit the ridge first
    const [wxRidge, wzMid] = cellToWorldXZ(metrics, 10, 16);
    const obliqueOrigin: [number, number, number] = [wxRidge - 20, 14, wzMid];
    const obliqueHit = raycastHeightfieldCell(obliqueOrigin, [1, -0.05, 0], z, metrics, chunks);
    expect(obliqueHit).not.toBeNull();
    expect(obliqueHit!.cell[0]).toBeLessThanOrEqual(10);
    expect(obliqueHit!.cell[1]).toBe(16);

    // 3. Ray aimed above the sky misses completely
    expect(raycastHeightfieldCell([0, 80, 0], [0, 1, 0], z, metrics, chunks)).toBeNull();
    expect(intersectRayAabb([0, 100, 0], [0, 1, 0], -10, 0, -10, 10, 10, 10)).toBeNull();
  });
});
