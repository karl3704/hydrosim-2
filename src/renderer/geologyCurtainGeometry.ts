import * as THREE from 'three';
import { cellToWorldXZ, type TerrainGridMetrics } from './terrainMath';

export type CurtainEdgeName = 'north' | 'east' | 'south' | 'west';

/** Explicit default vertical exaggeration applied to the geological cross-section curtain. */
export const DEFAULT_CURTAIN_EXAGGERATION = 3;
export const MIN_CURTAIN_EXAGGERATION = 1;
export const MAX_CURTAIN_EXAGGERATION = 10;
export const DEFAULT_FALLBACK_COLUMN_DEPTH_M = 6.0;

export interface CurtainEdgeLayout {
  readonly edge: CurtainEdgeName;
  readonly colStart: number;
  readonly colCount: number;
  readonly normal: readonly [number, number, number];
  readonly flipWinding: boolean;
}

export interface CurtainLayerLookup {
  readonly layerIndex: number;
  readonly nextLayerIndex: number;
  readonly localFraction: number;
  readonly physicalDepthM: number;
  readonly totalColumnDepthM: number;
  readonly beyondColumn: boolean;
}

export interface CurtainDepthOptions {
  readonly edgeLayerDepthM?: Float32Array | null;
  readonly layerCount?: number;
  readonly curtainExaggeration?: number;
  readonly fallbackColumnDepthM?: number;
}

export function clampCurtainExaggeration(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_CURTAIN_EXAGGERATION;
  return Math.max(MIN_CURTAIN_EXAGGERATION, Math.min(MAX_CURTAIN_EXAGGERATION, value));
}

export function computeCurtainSkirtDepthM(metrics: TerrainGridMetrics): number {
  const maxSpan = Math.max(metrics.widthM, metrics.depthM);
  return Math.max(metrics.dx * 2, Math.min(36, maxSpan * 0.045));
}

export function computeCurtainBaseY(minElevationM: number, metrics: TerrainGridMetrics): number {
  return minElevationM * metrics.verticalExaggeration - computeCurtainSkirtDepthM(metrics);
}

/** Computes the exact bottom world-Y of a border column from its surface topY and physical soil column depth. */
export function computeCurtainColumnBottomY(
  topY: number,
  columnDepthM: number,
  curtainExaggeration = DEFAULT_CURTAIN_EXAGGERATION,
): number {
  const safeDepth = Number.isFinite(columnDepthM) && columnDepthM > 0 ? columnDepthM : DEFAULT_FALLBACK_COLUMN_DEPTH_M;
  return topY - safeDepth * clampCurtainExaggeration(curtainExaggeration);
}

/**
 * Exact CPU mirror of the WebGL2 fragment shader stratigraphy depth lookup.
 * Maps visual depth below column surface (`topY - worldY`) through `curtainExaggeration`
 * onto the cumulative layer bottom depths (`[layer * totalCols + col]`).
 */
export function resolveCurtainLayerAtDepth(
  cumulativeDepthsM: Float32Array | readonly number[],
  col: number,
  totalCols: number,
  layerCount: number,
  visualDepthM: number,
  curtainExaggeration = DEFAULT_CURTAIN_EXAGGERATION,
): CurtainLayerLookup {
  const safeLayers = Math.max(1, Math.floor(layerCount));
  const maxL = safeLayers - 1;
  const exag = Math.max(1e-3, clampCurtainExaggeration(curtainExaggeration));
  const physicalDepthM = Math.max(0, Number.isFinite(visualDepthM) ? visualDepthM : 0) / exag;

  let prevBottomM = 0;
  for (let l = 0; l < safeLayers; l++) {
    const rawBottom = cumulativeDepthsM[l * totalCols + col] ?? prevBottomM;
    const bottomM = Math.max(prevBottomM, Number.isFinite(rawBottom) ? rawBottom : prevBottomM);
    if (physicalDepthM <= bottomM + 1e-6) {
      const dz = Math.max(1e-6, bottomM - prevBottomM);
      const localFraction = Math.max(0, Math.min(1, (physicalDepthM - prevBottomM) / dz));
      const totalColumnDepthM = Math.max(bottomM, cumulativeDepthsM[maxL * totalCols + col] ?? bottomM);
      return { layerIndex: l, nextLayerIndex: Math.min(l + 1, maxL), localFraction, physicalDepthM, totalColumnDepthM, beyondColumn: false };
    }
    prevBottomM = bottomM;
  }

  return { layerIndex: maxL, nextLayerIndex: maxL, localFraction: 1, physicalDepthM, totalColumnDepthM: prevBottomM, beyondColumn: physicalDepthM > prevBottomM + 1e-4 };
}

/** Column layout strictly matching src/worker/edgeCurtainPacker.ts (N, E, S, W). */
export function computeCurtainEdgeLayouts(nx: number, ny: number): readonly CurtainEdgeLayout[] {
  return [
    { edge: 'north', colStart: 0, colCount: nx, normal: [0, 0, -1], flipWinding: false },
    { edge: 'east', colStart: nx, colCount: ny, normal: [1, 0, 0], flipWinding: false },
    { edge: 'south', colStart: nx + ny, colCount: nx, normal: [0, 0, 1], flipWinding: true },
    { edge: 'west', colStart: 2 * nx + ny, colCount: ny, normal: [-1, 0, 0], flipWinding: true },
  ];
}

function edgeCellCoords(edge: CurtainEdgeName, i: number, nx: number, ny: number): [number, number] {
  if (edge === 'north') return [i, 0];
  if (edge === 'east') return [nx - 1, i];
  if (edge === 'south') return [i, ny - 1];
  return [0, i];
}

function getColumnTotalDepthM(
  col: number,
  totalCols: number,
  options: CurtainDepthOptions,
): number {
  const { edgeLayerDepthM, layerCount = 0, fallbackColumnDepthM = DEFAULT_FALLBACK_COLUMN_DEPTH_M } = options;
  if (edgeLayerDepthM && layerCount > 0) {
    const idx = (layerCount - 1) * totalCols + col;
    const total = edgeLayerDepthM[idx];
    if (total !== undefined && Number.isFinite(total) && total > 0) return total;
  }
  return fallbackColumnDepthM;
}

/**
 * Builds a watertight 4-edge vertical cross-section BufferGeometry aligned with TerrainMesh cell centers.
 * Each column extends from `topY` down to `topY - columnDepthM * curtainExaggeration`.
 */
export function buildGeologyCurtainGeometry(
  metrics: TerrainGridMetrics,
  elevation: Float32Array,
  options: CurtainDepthOptions = {},
): THREE.BufferGeometry {
  const { nx, ny } = metrics;
  const totalCols = 2 * (nx + ny);
  const vertCount = totalCols * 2;
  const layouts = computeCurtainEdgeLayouts(nx, ny);
  const exag = clampCurtainExaggeration(options.curtainExaggeration ?? DEFAULT_CURTAIN_EXAGGERATION);

  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  // vec4(col, colMin, colMax, topY)
  const meta = new Float32Array(vertCount * 4);
  const indexCount = 6 * (2 * (nx - 1) + 2 * (ny - 1));
  const indices = vertCount - 1 <= 0xffff ? new Uint16Array(indexCount) : new Uint32Array(indexCount);

  let idxPtr = 0;
  for (const layout of layouts) {
    const colMin = layout.colStart;
    const colMax = layout.colStart + layout.colCount - 1;
    const [nx0, ny0, nz0] = layout.normal;

    for (let i = 0; i < layout.colCount; i++) {
      const col = colMin + i;
      const [cx, cy] = edgeCellCoords(layout.edge, i, nx, ny);
      const [wx, wz] = cellToWorldXZ(metrics, cx, cy);
      const topY = (elevation[cy * nx + cx] ?? 0) * metrics.verticalExaggeration;
      const botY = computeCurtainColumnBottomY(topY, getColumnTotalDepthM(col, totalCols, options), exag);
      const u = (col + 0.5) / totalCols;

      const vTop = col * 2;
      const vBot = vTop + 1;
      positions[vTop * 3] = wx; positions[vTop * 3 + 1] = topY; positions[vTop * 3 + 2] = wz;
      positions[vBot * 3] = wx; positions[vBot * 3 + 1] = botY; positions[vBot * 3 + 2] = wz;

      normals[vTop * 3] = nx0; normals[vTop * 3 + 1] = ny0; normals[vTop * 3 + 2] = nz0;
      normals[vBot * 3] = nx0; normals[vBot * 3 + 1] = ny0; normals[vBot * 3 + 2] = nz0;

      uvs[vTop * 2] = u; uvs[vTop * 2 + 1] = 0;
      uvs[vBot * 2] = u; uvs[vBot * 2 + 1] = 1;

      meta[vTop * 4] = col; meta[vTop * 4 + 1] = colMin; meta[vTop * 4 + 2] = colMax; meta[vTop * 4 + 3] = topY;
      meta[vBot * 4] = col; meta[vBot * 4 + 1] = colMin; meta[vBot * 4 + 2] = colMax; meta[vBot * 4 + 3] = topY;

      if (i < layout.colCount - 1) {
        const a = vTop; const b = vTop + 2; const c = vBot; const d = vBot + 2;
        if (layout.flipWinding) {
          indices[idxPtr++] = a; indices[idxPtr++] = c; indices[idxPtr++] = b;
          indices[idxPtr++] = b; indices[idxPtr++] = c; indices[idxPtr++] = d;
        } else {
          indices[idxPtr++] = a; indices[idxPtr++] = b; indices[idxPtr++] = c;
          indices[idxPtr++] = b; indices[idxPtr++] = d; indices[idxPtr++] = c;
        }
      }
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setAttribute('aCurtainMeta', new THREE.BufferAttribute(meta, 4));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

/** Updates curtain top & per-column bottom Y positions + topY attribute in-place; returns minimum bottom Y. */
export function updateGeologyCurtainElevations(
  geometry: THREE.BufferGeometry,
  metrics: TerrainGridMetrics,
  elevation: Float32Array,
  options: CurtainDepthOptions = {},
): number {
  const posAttr = geometry.getAttribute('position') as THREE.BufferAttribute;
  const metaAttr = geometry.getAttribute('aCurtainMeta') as THREE.BufferAttribute;
  const arr = posAttr.array as Float32Array;
  const meta = metaAttr.array as Float32Array;
  const { nx, ny, verticalExaggeration } = metrics;
  const totalCols = 2 * (nx + ny);
  const exag = clampCurtainExaggeration(options.curtainExaggeration ?? DEFAULT_CURTAIN_EXAGGERATION);

  let minBotY = Number.POSITIVE_INFINITY;
  for (const layout of computeCurtainEdgeLayouts(nx, ny)) {
    for (let i = 0; i < layout.colCount; i++) {
      const col = layout.colStart + i;
      const [cx, cy] = edgeCellCoords(layout.edge, i, nx, ny);
      const topY = (elevation[cy * nx + cx] ?? 0) * verticalExaggeration;
      const botY = computeCurtainColumnBottomY(topY, getColumnTotalDepthM(col, totalCols, options), exag);
      arr[col * 6 + 1] = topY;
      arr[col * 6 + 4] = botY;
      meta[col * 8 + 3] = topY;
      meta[col * 8 + 7] = topY;
      if (botY < minBotY) minBotY = botY;
    }
  }
  posAttr.needsUpdate = true;
  metaAttr.needsUpdate = true;
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return Number.isFinite(minBotY) ? minBotY : 0;
}
