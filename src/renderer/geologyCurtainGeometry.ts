import * as THREE from 'three';
import { cellToWorldXZ, type TerrainGridMetrics } from './terrainMath';

export type CurtainEdgeName = 'north' | 'east' | 'south' | 'west';

export interface CurtainEdgeLayout {
  readonly edge: CurtainEdgeName;
  readonly colStart: number;
  readonly colCount: number;
  readonly normal: readonly [number, number, number];
  readonly flipWinding: boolean;
}

export function computeCurtainSkirtDepthM(metrics: TerrainGridMetrics): number {
  const maxSpan = Math.max(metrics.widthM, metrics.depthM);
  return Math.max(metrics.dx * 2, Math.min(36, maxSpan * 0.045));
}

export function computeCurtainBaseY(minElevationM: number, metrics: TerrainGridMetrics): number {
  return minElevationM * metrics.verticalExaggeration - computeCurtainSkirtDepthM(metrics);
}

/** Column layout strictly matching src/worker/framePacker.ts packEdgeCurtainRgba (N, E, S, W). */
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

/** Builds a watertight 4-edge vertical cross-section BufferGeometry aligned with TerrainMesh cell centers. */
export function buildGeologyCurtainGeometry(
  metrics: TerrainGridMetrics,
  elevation: Float32Array,
  baseY: number,
): THREE.BufferGeometry {
  const { nx, ny } = metrics;
  const totalCols = 2 * (nx + ny);
  const vertCount = totalCols * 2;
  const layouts = computeCurtainEdgeLayouts(nx, ny);

  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  const meta = new Float32Array(vertCount * 3);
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
      const u = (col + 0.5) / totalCols;

      const vTop = col * 2;
      const vBot = vTop + 1;
      positions[vTop * 3] = wx; positions[vTop * 3 + 1] = topY; positions[vTop * 3 + 2] = wz;
      positions[vBot * 3] = wx; positions[vBot * 3 + 1] = baseY; positions[vBot * 3 + 2] = wz;

      normals[vTop * 3] = nx0; normals[vTop * 3 + 1] = ny0; normals[vTop * 3 + 2] = nz0;
      normals[vBot * 3] = nx0; normals[vBot * 3 + 1] = ny0; normals[vBot * 3 + 2] = nz0;

      uvs[vTop * 2] = u; uvs[vTop * 2 + 1] = 0;
      uvs[vBot * 2] = u; uvs[vBot * 2 + 1] = 1;

      meta[vTop * 3] = col; meta[vTop * 3 + 1] = colMin; meta[vTop * 3 + 2] = colMax;
      meta[vBot * 3] = col; meta[vBot * 3 + 1] = colMin; meta[vBot * 3 + 2] = colMax;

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
  geometry.setAttribute('aCurtainMeta', new THREE.BufferAttribute(meta, 3));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

/** Updates curtain top & bottom Y positions in-place when terrainRevision changes. */
export function updateGeologyCurtainElevations(
  geometry: THREE.BufferGeometry,
  metrics: TerrainGridMetrics,
  elevation: Float32Array,
  baseY: number,
): void {
  const posAttr = geometry.getAttribute('position') as THREE.BufferAttribute;
  const arr = posAttr.array as Float32Array;
  const { nx, ny, verticalExaggeration } = metrics;
  for (const layout of computeCurtainEdgeLayouts(nx, ny)) {
    for (let i = 0; i < layout.colCount; i++) {
      const col = layout.colStart + i;
      const [cx, cy] = edgeCellCoords(layout.edge, i, nx, ny);
      arr[col * 6 + 1] = (elevation[cy * nx + cx] ?? 0) * verticalExaggeration;
      arr[col * 6 + 4] = baseY;
    }
  }
  posAttr.needsUpdate = true;
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
}

export function buildBedrockCapGeometry(metrics: TerrainGridMetrics, baseY: number): THREE.BufferGeometry {
  const [minX, minZ] = cellToWorldXZ(metrics, 0, 0);
  const [maxX, maxZ] = cellToWorldXZ(metrics, metrics.nx - 1, metrics.ny - 1);
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
    minX, baseY, minZ, maxX, baseY, minZ, minX, baseY, maxZ, maxX, baseY, maxZ,
  ]), 3));
  geom.setIndex([0, 1, 2, 1, 3, 2]);
  geom.computeBoundingBox();
  geom.computeBoundingSphere();
  return geom;
}
