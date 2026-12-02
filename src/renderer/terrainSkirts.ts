import * as THREE from 'three';
import { LOD_STRIDES, type TerrainChunkBounds } from './terrainChunks';
import { cellToWorldXZ, clamp01, type TerrainGridMetrics } from './terrainMath';

/** SWE [m] at which the normalized R8 snow texture saturates (250 mm SWE = full snowpack). */
export const SNOW_SWE_SATURATION_M = 0.25;

/** Default vertical LOD skirt depth multiplier relative to cell size dx. */
export const DEFAULT_SKIRT_DEPTH_CELLS = 2.5;
export const MIN_SKIRT_DEPTH_M = 2.0;

export interface BuiltChunkSkirtGeometry {
  readonly geometry: THREE.BufferGeometry;
  readonly lodIndices: readonly [THREE.BufferAttribute, THREE.BufferAttribute, THREE.BufferAttribute];
  readonly skirtDepthM: number;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/** Encodes snow water equivalent [m] into an R8 [0..255] texel for linear WebGL2 sampling. */
export function encodeSnowSweByte(sweM: number): number {
  if (!Number.isFinite(sweM) || sweM <= 0) return 0;
  return Math.round(clamp01(sweM / SNOW_SWE_SATURATION_M) * 255);
}

/** CPU mirror of the terrain shader snow-cover blend factor [0..1] with steep-cliff shedding. */
export function computeSnowCoverFactor(sweM: number, normalY: number): number {
  if (!Number.isFinite(sweM) || sweM <= 0) return 0;
  const normSwe = clamp01(sweM / SNOW_SWE_SATURATION_M);
  const slope = clamp01(1 - clamp01(normalY));
  const cliffShed = 1 - smoothstep(0.32, 0.58, slope) * 0.72;
  return clamp01(smoothstep(0.015, 0.24, normSwe) * cliffShed);
}

/** CPU mirror of terrain shader alpine snowpack tinting over natural ground albedo. */
export function applySnowCoverTint(
  rgb: readonly [number, number, number],
  sweM: number,
  normalY: number,
): [number, number, number] {
  const mask = computeSnowCoverFactor(sweM, normalY);
  if (mask <= 0) return [rgb[0], rgb[1], rgb[2]];
  return [
    clamp01(rgb[0] * (1 - mask) + 0.93 * mask),
    clamp01(rgb[1] * (1 - mask) + 0.95 * mask),
    clamp01(rgb[2] * (1 - mask) + 0.98 * mask),
  ];
}

function sampleStrideSeq(len: number, stride: number): number[] {
  const step = Math.max(1, Math.floor(stride));
  const seq: number[] = [];
  for (let i = 0; i < len - 1; i += step) seq.push(i);
  seq.push(len - 1);
  return seq;
}

/**
 * Builds outward-facing CCW perimeter skirt indices matching a chunk's LOD stride.
 * Vertex layout per side: 2 * sideLen vertices ([top_0, bot_0, top_1, bot_1, ...]) in order N, S, W, E.
 */
export function buildChunkSkirtIndices(cols: number, rows: number, stride: number): Uint16Array | Uint32Array {
  const xs = sampleStrideSeq(cols, stride);
  const ys = sampleStrideSeq(rows, stride);

  const northBase = 0;
  const southBase = cols * 2;
  const westBase = cols * 4;
  const eastBase = cols * 4 + rows * 2;

  const totalQuads = (xs.length - 1) * 2 + (ys.length - 1) * 2;
  const totalVerts = (cols + rows) * 4;
  const out = totalVerts <= 0x10000 ? new Uint16Array(totalQuads * 6) : new Uint32Array(totalQuads * 6);
  let ptr = 0;

  const pushQuad = (t0: number, b0: number, t1: number, b1: number, flipWinding: boolean): void => {
    if (flipWinding) {
      out[ptr++] = t0; out[ptr++] = b0; out[ptr++] = t1;
      out[ptr++] = t1; out[ptr++] = b0; out[ptr++] = b1;
    } else {
      out[ptr++] = t0; out[ptr++] = t1; out[ptr++] = b0;
      out[ptr++] = t1; out[ptr++] = b1; out[ptr++] = b0;
    }
  };

  // North edge (y = 0, outward normal -Z): (t0, t1, b0), (t1, b1, b0)
  for (let i = 0; i < xs.length - 1; i++) {
    const c0 = xs[i]!; const c1 = xs[i + 1]!;
    pushQuad(northBase + c0 * 2, northBase + c0 * 2 + 1, northBase + c1 * 2, northBase + c1 * 2 + 1, false);
  }
  // South edge (y = rows - 1, outward normal +Z): (t0, b0, t1), (t1, b0, b1)
  for (let i = 0; i < xs.length - 1; i++) {
    const c0 = xs[i]!; const c1 = xs[i + 1]!;
    pushQuad(southBase + c0 * 2, southBase + c0 * 2 + 1, southBase + c1 * 2, southBase + c1 * 2 + 1, true);
  }
  // West edge (x = 0, outward normal -X): (t0, b0, t1), (t1, b0, b1)
  for (let i = 0; i < ys.length - 1; i++) {
    const r0 = ys[i]!; const r1 = ys[i + 1]!;
    pushQuad(westBase + r0 * 2, westBase + r0 * 2 + 1, westBase + r1 * 2, westBase + r1 * 2 + 1, true);
  }
  // East edge (x = cols - 1, outward normal +X): (t0, t1, b0), (t1, b1, b0)
  for (let i = 0; i < ys.length - 1; i++) {
    const r0 = ys[i]!; const r1 = ys[i + 1]!;
    pushQuad(eastBase + r0 * 2, eastBase + r0 * 2 + 1, eastBase + r1 * 2, eastBase + r1 * 2 + 1, false);
  }

  return out;
}

/**
 * Builds perimeter vertical LOD skirts for a terrain chunk to hide T-junction cracks
 * between neighboring chunks rendered at different LOD levels.
 */
export function buildChunkSkirtGeometry(
  bounds: TerrainChunkBounds,
  metrics: TerrainGridMetrics,
  skirtDepthM: number = Math.max(MIN_SKIRT_DEPTH_M, metrics.dx * DEFAULT_SKIRT_DEPTH_CELLS),
): BuiltChunkSkirtGeometry {
  const cols = bounds.x1 - bounds.x0 + 1;
  const rows = bounds.y1 - bounds.y0 + 1;
  const vertCount = (cols + rows) * 4;

  const positions = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  const gridCoords = new Float32Array(vertCount * 2);
  const skirtDrops = new Float32Array(vertCount);

  let vIdx = 0;
  const writePair = (gx: number, gy: number): void => {
    const [wx, wz] = cellToWorldXZ(metrics, gx, gy);
    const u = (gx + 0.5) / metrics.nx;
    const v = (gy + 0.5) / metrics.ny;
    for (let k = 0; k < 2; k++) {
      const pOff = vIdx * 3;
      const uOff = vIdx * 2;
      positions[pOff] = wx;
      positions[pOff + 1] = 0;
      positions[pOff + 2] = wz;
      uvs[uOff] = u;
      uvs[uOff + 1] = v;
      gridCoords[uOff] = gx;
      gridCoords[uOff + 1] = gy;
      skirtDrops[vIdx] = k === 0 ? 0 : skirtDepthM;
      vIdx++;
    }
  };

  for (let lx = 0; lx < cols; lx++) writePair(bounds.x0 + lx, bounds.y0);
  for (let lx = 0; lx < cols; lx++) writePair(bounds.x0 + lx, bounds.y1);
  for (let ly = 0; ly < rows; ly++) writePair(bounds.x0, bounds.y0 + ly);
  for (let ly = 0; ly < rows; ly++) writePair(bounds.x1, bounds.y0 + ly);

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setAttribute('aGridCoord', new THREE.BufferAttribute(gridCoords, 2));
  geometry.setAttribute('aSkirtDrop', new THREE.BufferAttribute(skirtDrops, 1));

  const lod0 = new THREE.BufferAttribute(buildChunkSkirtIndices(cols, rows, LOD_STRIDES[0]), 1);
  const lod1 = new THREE.BufferAttribute(buildChunkSkirtIndices(cols, rows, LOD_STRIDES[1]), 1);
  const lod2 = new THREE.BufferAttribute(buildChunkSkirtIndices(cols, rows, LOD_STRIDES[2]), 1);
  geometry.setIndex(lod0);

  return { geometry, lodIndices: [lod0, lod1, lod2], skirtDepthM };
}

/** Syncs skirt boundingBox & boundingSphere downward by skirtDepthM for exact frustum culling. */
export function syncSkirtGeometryVolumes(
  nodes: ReadonlyArray<{
    readonly bounds: TerrainChunkBounds;
    readonly skirtGeometry: THREE.BufferGeometry;
    readonly skirtDepthM: number;
  }>,
): void {
  for (const node of nodes) {
    const b = node.bounds;
    const minY = b.minY - node.skirtDepthM;
    node.skirtGeometry.boundingBox = new THREE.Box3(
      new THREE.Vector3(b.minX, minY, b.minZ),
      new THREE.Vector3(b.maxX, b.maxY, b.maxZ),
    );
    const centerY = (minY + b.maxY) * 0.5;
    const radius = Math.hypot((b.maxX - b.minX) * 0.5, (b.maxY - minY) * 0.5, (b.maxZ - b.minZ) * 0.5);
    node.skirtGeometry.boundingSphere = new THREE.Sphere(
      new THREE.Vector3(b.centerX, centerY, b.centerZ),
      Math.max(1e-3, radius),
    );
  }
}
