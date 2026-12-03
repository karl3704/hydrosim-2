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
}

export interface BuildingInstanceTransform {
  readonly buildingId: number;
  readonly occupancy: BuildingOccupancy;
  readonly structuralState: BuildingStructuralState;
  readonly x: number;
  readonly baseY: number;
  readonly z: number;
  readonly widthX: number;
  readonly heightM: number;
  readonly depthZ: number;
  readonly colorHex: number;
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

const STORY_HEIGHT_M: Readonly<Record<BuildingOccupancy, number>> = {
  residential: 3.0,
  commercial: 3.5,
  industrial: 4.0,
  infrastructure: 4.0,
};

const BUILDING_PALETTE: Readonly<Record<BuildingOccupancy, Readonly<Record<BuildingStructuralState, number>>>> = {
  residential: { intact: 0xfff3eb, damaged: 0xffe09e, collapsed: 0x99897c },
  commercial: { intact: 0xe3edf7, damaged: 0xfad289, collapsed: 0x8a837e },
  industrial: { intact: 0xcfdbe6, damaged: 0xf0c478, collapsed: 0x7e7975 },
  infrastructure: { intact: 0xe0f2ec, damaged: 0xf5cc7d, collapsed: 0x857f7a },
};

const BUILDING_HIGHLIGHT_HEX = 0xffe66d;

const RETENTION_CURB_HEX = 0x5c7c89;

export function computeBuildingColorHex(
  occupancy: BuildingOccupancy,
  structuralState: BuildingStructuralState,
): number {
  return BUILDING_PALETTE[occupancy][structuralState];
}

/**
 * Computes ground-seated 3D transforms for procedural buildings in intact, damaged, or collapsed state.
 * Embeds foundations cleanly so sloped footprints never float above the terrain mesh.
 */
export function computeBuildingPlacements(
  elevation: Float32Array,
  metrics: TerrainGridMetrics,
  buildings: readonly BuildingVisualSpec[],
): BuildingInstanceTransform[] {
  const cellCount = metrics.nx * metrics.ny;
  if (buildings.length === 0 || elevation.length < cellCount) return [];

  const out: BuildingInstanceTransform[] = [];
  const embedM = 0.25 * metrics.verticalExaggeration;

  for (const b of buildings) {
    if (b.footprintCells.length === 0) continue;
    let minCx = Infinity;
    let maxCx = -Infinity;
    let minCy = Infinity;
    let maxCy = -Infinity;
    let minGroundY = Infinity;

    for (const [rawX, rawY] of b.footprintCells) {
      if (rawX < 0 || rawX >= metrics.nx || rawY < 0 || rawY >= metrics.ny) continue;
      if (rawX < minCx) minCx = rawX;
      if (rawX > maxCx) maxCx = rawX;
      if (rawY < minCy) minCy = rawY;
      if (rawY > maxCy) maxCy = rawY;
      const [wx, wz] = cellToWorldXZ(metrics, rawX, rawY);
      const gy = sampleElevationBilinear(elevation, metrics, wx, wz);
      if (gy < minGroundY) minGroundY = gy;
    }
    if (!Number.isFinite(minCx) || !Number.isFinite(minGroundY)) continue;

    const [x0, z0] = cellToWorldXZ(metrics, minCx, minCy);
    const [x1, z1] = cellToWorldXZ(metrics, maxCx, maxCy);
    const centerX = (x0 + x1) * 0.5;
    const centerZ = (z0 + z1) * 0.5;
    const spanX = (maxCx - minCx + 1) * metrics.dx;
    const spanZ = (maxCy - minCy + 1) * metrics.dx;
    const inset = b.structuralState === 'collapsed' ? 0.98 : 0.90;

    const stories = Math.max(1, b.stories);
    const storyH = STORY_HEIGHT_M[b.occupancy] ?? 3.0;
    const intactHeightM = stories * storyH * metrics.verticalExaggeration;
    const heightM =
      b.structuralState === 'collapsed'
        ? Math.max(1.1, Math.min(2.6, intactHeightM * 0.35))
        : b.structuralState === 'damaged'
          ? intactHeightM * 0.92
          : intactHeightM;

    const floorY = Math.max(minGroundY, b.floorElevationM * metrics.verticalExaggeration);
    const baseY = minGroundY - embedM;
    const totalHeightM = Math.max(heightM, floorY + heightM - baseY);

    out.push({
      buildingId: b.id,
      occupancy: b.occupancy,
      structuralState: b.structuralState,
      x: centerX,
      baseY,
      z: centerZ,
      widthX: Math.max(metrics.dx * 0.8, spanX * inset),
      heightM: totalHeightM,
      depthZ: Math.max(metrics.dx * 0.8, spanZ * inset),
      colorHex: computeBuildingColorHex(b.occupancy, b.structuralState),
    });
  }
  return out;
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

export function writeBuildingInstanceMatrices(
  buildings: readonly BuildingInstanceTransform[],
  meshes: {
    readonly intact: THREE.InstancedMesh | null;
    readonly damaged: THREE.InstancedMesh | null;
    readonly collapsed: THREE.InstancedMesh | null;
  },
  s: MatrixScratch,
  highlightedBuildingId: number | null = null,
): void {
  let ii = 0;
  let di = 0;
  let ci = 0;
  s.quat.identity();
  for (const b of buildings) {
    s.pos.set(b.x, b.baseY, b.z);
    const isHl = highlightedBuildingId !== null && b.buildingId === highlightedBuildingId;
    const scaleBoost = isHl ? 1.08 : 1.0;
    s.scale.set(b.widthX * scaleBoost, b.heightM * scaleBoost, b.depthZ * scaleBoost);
    s.mat.compose(s.pos, s.quat, s.scale);
    const target =
      b.structuralState === 'intact'
        ? meshes.intact
        : b.structuralState === 'damaged'
          ? meshes.damaged
          : meshes.collapsed;
    const idx = b.structuralState === 'intact' ? ii++ : b.structuralState === 'damaged' ? di++ : ci++;
    if (target) {
      target.setMatrixAt(idx, s.mat);
      target.setColorAt(idx, s.color.setHex(isHl ? BUILDING_HIGHLIGHT_HEX : b.colorHex));
    }
  }
  for (const m of [meshes.intact, meshes.damaged, meshes.collapsed]) {
    if (!m) continue;
    m.instanceMatrix.needsUpdate = true;
    if (m.instanceColor) m.instanceColor.needsUpdate = true;
  }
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
