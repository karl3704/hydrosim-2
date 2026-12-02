import * as THREE from 'three';
import { cellToWorldXZ, type TerrainGridMetrics } from './terrainMath';

export const DEFAULT_CHUNK_CELLS = 64 as const;
export const LOD_STRIDES = [1, 2, 4] as const;

export type TerrainLodLevel = 0 | 1 | 2;

export interface TerrainChunkBounds {
  readonly id: number;
  readonly chunkX: number;
  readonly chunkY: number;
  readonly x0: number;
  readonly x1: number;
  readonly y0: number;
  readonly y1: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  minY: number;
  maxY: number;
  readonly centerX: number;
  centerY: number;
  readonly centerZ: number;
  radius: number;
}

export interface BuiltChunkGeometry {
  readonly geometry: THREE.BufferGeometry;
  readonly lodIndices: readonly [THREE.BufferAttribute, THREE.BufferAttribute, THREE.BufferAttribute];
}

export interface ChunkVolumeNode {
  readonly bounds: TerrainChunkBounds;
  readonly geometry: THREE.BufferGeometry;
}

/** Updates chunk vertical bounds from elevation and syncs Three.js boundingBox/boundingSphere for frustum culling. */
export function syncChunkGeometryVolumes(
  nodes: readonly ChunkVolumeNode[],
  elevation: Float32Array,
  metrics: TerrainGridMetrics,
): void {
  const allBounds = nodes.map((n) => n.bounds);
  updateChunkVerticalBounds(allBounds, elevation, metrics);
  for (const node of nodes) {
    const b = node.bounds;
    node.geometry.boundingBox = new THREE.Box3(
      new THREE.Vector3(b.minX, b.minY, b.minZ),
      new THREE.Vector3(b.maxX, b.maxY, b.maxZ),
    );
    node.geometry.boundingSphere = new THREE.Sphere(
      new THREE.Vector3(b.centerX, b.centerY, b.centerZ),
      Math.max(1e-3, b.radius),
    );
  }
}

/** Partitions a terrain grid into seam-sharing chunk bounds for frustum culling and LOD. */
export function computeChunkPartitions(
  metrics: TerrainGridMetrics,
  chunkCells: number = DEFAULT_CHUNK_CELLS,
): TerrainChunkBounds[] {
  const chunksX = Math.max(1, Math.ceil((metrics.nx - 1) / chunkCells));
  const chunksY = Math.max(1, Math.ceil((metrics.ny - 1) / chunkCells));
  const chunks: TerrainChunkBounds[] = [];
  let id = 0;

  for (let cy = 0; cy < chunksY; cy++) {
    const y0 = cy * chunkCells;
    const y1 = Math.min(metrics.ny - 1, (cy + 1) * chunkCells);
    for (let cx = 0; cx < chunksX; cx++) {
      const x0 = cx * chunkCells;
      const x1 = Math.min(metrics.nx - 1, (cx + 1) * chunkCells);
      const [minX, minZ] = cellToWorldXZ(metrics, x0, y0);
      const [maxX, maxZ] = cellToWorldXZ(metrics, x1, y1);
      const centerX = (minX + maxX) * 0.5;
      const centerZ = (minZ + maxZ) * 0.5;
      chunks.push({
        id: id++,
        chunkX: cx,
        chunkY: cy,
        x0,
        x1,
        y0,
        y1,
        minX,
        maxX,
        minZ,
        maxZ,
        minY: 0,
        maxY: 0,
        centerX,
        centerY: 0,
        centerZ,
        radius: Math.hypot((maxX - minX) * 0.5, (maxZ - minZ) * 0.5),
      });
    }
  }
  return chunks;
}

/** Recomputes each chunk's exact vertical AABB and bounding sphere from current elevations. */
export function updateChunkVerticalBounds(
  chunks: readonly TerrainChunkBounds[],
  elevation: Float32Array,
  metrics: TerrainGridMetrics,
): void {
  const { nx, verticalExaggeration } = metrics;
  for (const chunk of chunks) {
    let minY = Infinity;
    let maxY = -Infinity;
    for (let y = chunk.y0; y <= chunk.y1; y++) {
      const rowOffset = y * nx;
      for (let x = chunk.x0; x <= chunk.x1; x++) {
        const yVal = (elevation[rowOffset + x] ?? 0) * verticalExaggeration;
        if (yVal < minY) minY = yVal;
        if (yVal > maxY) maxY = yVal;
      }
    }
    chunk.minY = Number.isFinite(minY) ? minY : 0;
    chunk.maxY = Number.isFinite(maxY) ? maxY : 0;
    chunk.centerY = (chunk.minY + chunk.maxY) * 0.5;
    chunk.radius = Math.hypot(
      (chunk.maxX - chunk.minX) * 0.5,
      (chunk.maxY - chunk.minY) * 0.5,
      (chunk.maxZ - chunk.minZ) * 0.5,
    );
  }
}

/** Selects discrete chunk LOD (0 = full, 1 = half, 2 = quarter) from camera distance and preset multipliers. */
export function selectChunkLod(
  distanceToChunkM: number,
  chunkSpanM: number,
  multipliers: readonly [number, number],
): TerrainLodLevel {
  const span = Math.max(1e-3, chunkSpanM);
  const d = Math.max(0, distanceToChunkM);
  if (d <= span * multipliers[0]) return 0;
  if (d <= span * multipliers[1]) return 1;
  return 2;
}

/**
 * Builds watertight CCW (+Y up) triangle indices for a chunk vertex grid (cols x rows) at a given LOD stride.
 * Always includes the far boundary column (cols - 1) and row (rows - 1) so adjacent chunks share exact edges.
 */
export function buildChunkGridIndices(cols: number, rows: number, stride: number): Uint16Array | Uint32Array {
  const step = Math.max(1, Math.floor(stride));
  const xs: number[] = [];
  for (let x = 0; x < cols - 1; x += step) xs.push(x);
  xs.push(cols - 1);

  const ys: number[] = [];
  for (let y = 0; y < rows - 1; y += step) ys.push(y);
  ys.push(rows - 1);

  const quadCount = (xs.length - 1) * (ys.length - 1);
  const indexCount = quadCount * 6;
  const maxVertex = cols * rows - 1;
  const out = maxVertex <= 0xffff ? new Uint16Array(indexCount) : new Uint32Array(indexCount);

  let ptr = 0;
  for (let iy = 0; iy < ys.length - 1; iy++) {
    const r0 = ys[iy]! * cols;
    const r1 = ys[iy + 1]! * cols;
    for (let ix = 0; ix < xs.length - 1; ix++) {
      const c0 = xs[ix]!;
      const c1 = xs[ix + 1]!;
      const a = r0 + c0;
      const b = r0 + c1;
      const c = r1 + c0;
      const d = r1 + c1;
      out[ptr++] = a;
      out[ptr++] = c;
      out[ptr++] = b;
      out[ptr++] = b;
      out[ptr++] = c;
      out[ptr++] = d;
    }
  }
  return out;
}

/** Creates a chunk BufferGeometry with static XZ/UV/grid-coord attributes and 3 pre-built LOD index buffers. */
export function buildChunkGeometry(
  bounds: TerrainChunkBounds,
  metrics: TerrainGridMetrics,
): BuiltChunkGeometry {
  const cols = bounds.x1 - bounds.x0 + 1;
  const rows = bounds.y1 - bounds.y0 + 1;
  const vertCount = cols * rows;

  const positions = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  const gridCoords = new Float32Array(vertCount * 2);

  let pOff = 0;
  let uOff = 0;
  for (let ly = 0; ly < rows; ly++) {
    const gy = bounds.y0 + ly;
    const v = (gy + 0.5) / metrics.ny;
    for (let lx = 0; lx < cols; lx++) {
      const gx = bounds.x0 + lx;
      const [wx, wz] = cellToWorldXZ(metrics, gx, gy);
      positions[pOff++] = wx;
      positions[pOff++] = 0;
      positions[pOff++] = wz;
      uvs[uOff] = (gx + 0.5) / metrics.nx;
      uvs[uOff + 1] = v;
      gridCoords[uOff] = gx;
      gridCoords[uOff + 1] = gy;
      uOff += 2;
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setAttribute('aGridCoord', new THREE.BufferAttribute(gridCoords, 2));
  geometry.setAttribute('aSkirtDrop', new THREE.BufferAttribute(new Float32Array(vertCount), 1));

  const lod0 = new THREE.BufferAttribute(buildChunkGridIndices(cols, rows, LOD_STRIDES[0]), 1);
  const lod1 = new THREE.BufferAttribute(buildChunkGridIndices(cols, rows, LOD_STRIDES[1]), 1);
  const lod2 = new THREE.BufferAttribute(buildChunkGridIndices(cols, rows, LOD_STRIDES[2]), 1);
  geometry.setIndex(lod0);

  return { geometry, lodIndices: [lod0, lod1, lod2] };
}
