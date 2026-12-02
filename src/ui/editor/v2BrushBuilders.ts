import { cellIndex, type GridConfig } from '../../core/state/arena';
import { VEG_TYPES } from '../../core/state/vegetationSpecs';
import { type DefenceFaceInput } from '../../core/v2/defences';
import { iterateBrushDiskCells } from '../../worker/brushApplier';
import { type EditorBrushCommand } from '../../worker/protocol';
import { MAX_BRUSH_RADIUS_CELLS, MIN_BRUSH_RADIUS_CELLS, type EditorBrushConfig } from './editorTypes';

const clampInt = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, Math.round(v)));

/** Computes the next collision-free numeric building ID. */
export function nextBuildingId(existingIds?: readonly number[]): number {
  let maxId = 0;
  for (const id of existingIds ?? []) {
    if (Number.isInteger(id) && id > maxId) maxId = id;
  }
  return maxId + 1;
}

/** Computes the next collision-free v2 defence ID (e.g. `defence-1`, `defence-2`). */
export function nextDefenceId(prefix: string, existingIds?: readonly string[]): string {
  const used = new Set(existingIds ?? []);
  let n = used.size + 1;
  while (used.has(`${prefix}-${n}`)) n++;
  return `${prefix}-${n}`;
}

export interface BuildingFootprintLike {
  readonly id: number;
  readonly footprintCells: readonly (readonly [number, number])[];
}

export interface PlaceBuildingBuildResult {
  readonly command: EditorBrushCommand | null;
  readonly conflictBuildingId: number | null;
}

/** Builds a v2 `place_building` command after checking cell occupancy against existing buildings (P0-2). */
export function buildPlaceBuildingOutcome(
  grid: GridConfig,
  config: EditorBrushConfig,
  cell: readonly [number, number],
  elevation?: Float32Array | null,
  existingBuildings?: readonly BuildingFootprintLike[],
  existingBuildingIds?: readonly number[],
): PlaceBuildingBuildResult {
  const size = clampInt(config.buildingFootprintSize, 1, 3);
  const half = Math.floor((size - 1) / 2);
  const startX = clampInt(cell[0] - half, 0, Math.max(0, grid.nx - size));
  const startY = clampInt(cell[1] - half, 0, Math.max(0, grid.ny - size));

  const occupied = new Map<number, number>();
  for (const b of existingBuildings ?? []) {
    for (const [bx, by] of b.footprintCells) {
      if (bx >= 0 && bx < grid.nx && by >= 0 && by < grid.ny) {
        occupied.set(cellIndex(grid.nx, bx, by), b.id);
      }
    }
  }

  const cells: Array<readonly [number, number]> = [];
  let zSum = 0;
  const hasElev = elevation && elevation.length === grid.nx * grid.ny;
  for (let dy = 0; dy < size; dy++) {
    for (let dx = 0; dx < size; dx++) {
      const gx = startX + dx;
      const gy = startY + dy;
      const flat = cellIndex(grid.nx, gx, gy);
      const conflictId = occupied.get(flat);
      if (conflictId !== undefined) {
        return { command: null, conflictBuildingId: conflictId };
      }
      cells.push([gx, gy] as const);
      if (hasElev) zSum += elevation[flat] ?? 0;
    }
  }
  const floorElevationM = hasElev && cells.length > 0 ? Math.round((zSum / cells.length) * 100) / 100 : undefined;
  const ids = existingBuildingIds ?? existingBuildings?.map((b) => b.id);

  return {
    command: {
      kind: 'place_building',
      buildingId: nextBuildingId(ids),
      cells,
      occupancy: config.buildingOccupancy,
      stories: clampInt(config.buildingStories, 1, 10),
      ...(floorElevationM !== undefined ? { floorElevationM } : {}),
    },
    conflictBuildingId: null,
  };
}

/** Builds a v2 `place_building` brush command centered on the clicked cell. */
export function buildPlaceBuildingCommand(
  grid: GridConfig,
  config: EditorBrushConfig,
  cell: readonly [number, number],
  elevation?: Float32Array | null,
  existingBuildingIds?: readonly number[],
): EditorBrushCommand {
  const res = buildPlaceBuildingOutcome(grid, config, cell, elevation, undefined, existingBuildingIds);
  return res.command!;
}

/** Rasterizes a continuous chain of barrier faces between two clicked map cells. */
export function rasterizeDefenceFacesBetween(
  grid: GridConfig,
  start: readonly [number, number],
  end: readonly [number, number],
): DefenceFaceInput[] {
  const x0 = clampInt(start[0], 0, grid.nx - 1);
  const y0 = clampInt(start[1], 0, grid.ny - 1);
  const x1 = clampInt(end[0], 0, grid.nx - 1);
  const y1 = clampInt(end[1], 0, grid.ny - 1);

  const faces: DefenceFaceInput[] = [];
  const seen = new Set<string>();
  const pushFace = (axis: 'x' | 'y', fx: number, fy: number): void => {
    const key = `${axis}:${fx}:${fy}`;
    if (seen.has(key)) return;
    seen.add(key);
    faces.push({ axis, x: fx, y: fy });
  };

  const dx = x1 - x0;
  const dy = y1 - y0;
  const steps = Math.max(Math.abs(dx), Math.abs(dy));
  const horiz = Math.abs(dx) >= Math.abs(dy);
  for (let s = 0; s <= steps; s++) {
    const t = steps === 0 ? 1 : s / steps;
    const gx = clampInt(x0 + dx * t, 0, grid.nx - 1);
    const gy = clampInt(y0 + dy * t, 0, grid.ny - 1);
    if (horiz) pushFace('y', gx, Math.min(grid.ny, gy + 1));
    else pushFace('x', Math.min(grid.nx, gx + 1), gy);
  }
  return faces;
}

/** Builds a v2 `apply_defence` command (2-click line for barriers, 1-click disk for basins/afforestation). */
export function buildPlaceDefenceOutcome(
  grid: GridConfig,
  config: EditorBrushConfig,
  cell: readonly [number, number],
  existingDefenceIds?: readonly string[],
): {
  readonly commands: readonly EditorBrushCommand[];
  readonly nextDefencePendingStart: readonly [number, number] | null;
} {
  const cx = clampInt(cell[0], 0, grid.nx - 1);
  const cy = clampInt(cell[1], 0, grid.ny - 1);
  const kind = config.defenceKind;

  if (kind === 'floodwall' || kind === 'levee' || kind === 'mobile_barrier') {
    if (!config.defencePendingStart) {
      return { commands: [], nextDefencePendingStart: [cx, cy] };
    }
    const faces = rasterizeDefenceFacesBetween(grid, config.defencePendingStart, [cx, cy]);
    const heightAboveBedM = Math.max(0.2, Number.isFinite(config.defenceHeightM) ? config.defenceHeightM : 2.0);
    return {
      commands: [
        {
          kind: 'apply_defence',
          defence: {
            id: nextDefenceId(kind, existingDefenceIds),
            kind,
            faces,
            heightAboveBedM,
            ...(kind === 'mobile_barrier' ? { deployed: true } : {}),
          },
        },
      ],
      nextDefencePendingStart: null,
    };
  }

  const radius = Math.max(MIN_BRUSH_RADIUS_CELLS, Math.min(MAX_BRUSH_RADIUS_CELLS, config.radiusCells));
  const cells: Array<readonly [number, number]> = [];
  iterateBrushDiskCells(grid.nx, grid.ny, cx, cy, radius, (x, y) => {
    cells.push([x, y] as const);
  });

  if (kind === 'retention_basin') {
    const excavationDepthM = Math.max(0.2, Number.isFinite(config.defenceExcavationM) ? config.defenceExcavationM : 2.0);
    return {
      commands: [
        {
          kind: 'apply_defence',
          defence: {
            id: nextDefenceId('basin', existingDefenceIds),
            kind: 'retention_basin',
            cells,
            excavationDepthM,
          },
        },
      ],
      nextDefencePendingStart: null,
    };
  }

  const vegType =
    config.vegType === VEG_TYPES.DECIDUOUS_FOREST ||
    config.vegType === VEG_TYPES.CONIFEROUS_FOREST ||
    config.vegType === VEG_TYPES.SHRUB
      ? config.vegType
      : VEG_TYPES.DECIDUOUS_FOREST;

  return {
    commands: [
      {
        kind: 'apply_defence',
        defence: {
          id: nextDefenceId('forest', existingDefenceIds),
          kind: 'afforestation',
          cells,
          vegType,
          vegAgeYears: Math.max(5, config.vegAgeYears),
        },
      },
    ],
    nextDefencePendingStart: null,
  };
}
