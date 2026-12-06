import type * as THREE from 'three';
import { type BuildingOccupancy, type BuildingStructuralState } from '../core/v2/buildingRegistry';
import { type MatrixScratch } from './instancedMatrixWriters';
import { cellToWorldXZ, sampleElevationBilinear, type TerrainGridMetrics } from './terrainMath';

export interface BuildingVisualSpec {
  readonly id: number;
  readonly footprintCells: readonly (readonly [number, number])[];
  readonly floorElevationM: number;
  readonly stories: number;
  readonly occupancy: BuildingOccupancy;
  readonly structuralState: BuildingStructuralState;
  /** Session 28.2: real outline [grid metres, x east / y south from the north-west corner]; absent = cell footprint. */
  readonly outlineM?: readonly (readonly [number, number])[];
  /** Session 28.2: real building height [m]; absent = storeys × storey height. */
  readonly heightM?: number;
}

export interface RetentionBasinVisualSpec {
  readonly id: string;
  readonly cells: readonly (readonly [number, number])[];
  readonly excavationDepthM: number;
}

export interface RetentionBasinInstanceTransform {
  readonly basinId: string;
  readonly x: number;
  readonly groundY: number;
  readonly z: number;
  readonly widthM: number;
  readonly heightM: number;
  readonly depthM: number;
  readonly colorHex: number;
}

const BUILDING_PALETTE: Readonly<Record<BuildingOccupancy, Readonly<Record<BuildingStructuralState, number>>>> = {
  residential: { intact: 0xfff3eb, damaged: 0xffe09e, collapsed: 0x99897c },
  commercial: { intact: 0xe3edf7, damaged: 0xfad289, collapsed: 0x8a837e },
  industrial: { intact: 0xcfdbe6, damaged: 0xf0c478, collapsed: 0x7e7975 },
  infrastructure: { intact: 0xe0f2ec, damaged: 0xf5cc7d, collapsed: 0x857f7a },
};

const RETENTION_CURB_HEX = 0x5c7c89;

export function computeBuildingColorHex(
  occupancy: BuildingOccupancy,
  structuralState: BuildingStructuralState,
): number {
  return BUILDING_PALETTE[occupancy][structuralState];
}

/** Places perimeter riprap curb markers around excavated retention basins for clear 3D legibility. */
export function computeRetentionBasinPlacements(
  elevation: Float32Array,
  metrics: TerrainGridMetrics,
  basins: readonly RetentionBasinVisualSpec[],
): RetentionBasinInstanceTransform[] {
  const cellCount = metrics.nx * metrics.ny;
  if (basins.length === 0 || elevation.length < cellCount) return [];

  const out: RetentionBasinInstanceTransform[] = [];
  const curbHeightM = Math.max(0.45, metrics.dx * 0.22) * metrics.verticalExaggeration;

  for (const basin of basins) {
    const cellSet = new Set<string>();
    for (const [cx, cy] of basin.cells) {
      if (cx >= 0 && cx < metrics.nx && cy >= 0 && cy < metrics.ny) cellSet.add(`${cx}:${cy}`);
    }
    for (const [cx, cy] of basin.cells) {
      if (!cellSet.has(`${cx}:${cy}`)) continue;
      // Only place riprap curb markers on perimeter cells of the basin to keep instance count lean
      const isPerimeter =
        !cellSet.has(`${cx - 1}:${cy}`) ||
        !cellSet.has(`${cx + 1}:${cy}`) ||
        !cellSet.has(`${cx}:${cy - 1}`) ||
        !cellSet.has(`${cx}:${cy + 1}`);
      if (!isPerimeter) continue;
      const [wx, wz] = cellToWorldXZ(metrics, cx, cy);
      const groundY = sampleElevationBilinear(elevation, metrics, wx, wz);
      out.push({
        basinId: basin.id,
        x: wx,
        groundY: groundY - 0.12 * metrics.verticalExaggeration,
        z: wz,
        widthM: metrics.dx * 0.42,
        heightM: curbHeightM,
        depthM: metrics.dx * 0.42,
        colorHex: RETENTION_CURB_HEX,
      });
    }
  }
  return out;
}

export function writeRetentionBasinInstanceMatrices(
  markers: readonly RetentionBasinInstanceTransform[],
  mesh: THREE.InstancedMesh | null,
  s: MatrixScratch,
): void {
  if (!mesh) return;
  s.quat.identity();
  for (let i = 0; i < markers.length; i++) {
    const mk = markers[i]!;
    s.pos.set(mk.x, mk.groundY, mk.z);
    s.scale.set(mk.widthM, mk.heightM, mk.depthM);
    s.mat.compose(s.pos, s.quat, s.scale);
    mesh.setMatrixAt(i, s.mat);
    mesh.setColorAt(i, s.color.setHex(mk.colorHex));
  }
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
}
