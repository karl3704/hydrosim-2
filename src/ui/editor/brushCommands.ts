import { type BoundarySpec } from '../../core/engine/computeBackend';
import { type GaugeStationSpec } from '../../core/hydro/gauges';
import { NO_BARRIER, cellIndex, type GridConfig } from '../../core/state/arena';
import { type EditorBrushCommand } from '../../worker/protocol';
import {
  MAX_BRUSH_RADIUS_CELLS,
  MIN_BRUSH_RADIUS_CELLS,
  adaptSoilLayersToCount,
  type EditorBrushConfig,
} from './editorTypes';
import {
  buildPlaceBuildingOutcome,
  buildPlaceDefenceOutcome,
  type BuildingFootprintLike,
} from './v2BrushBuilders';

export interface BuildBrushContext {
  readonly grid: GridConfig;
  readonly config: EditorBrushConfig;
  readonly cell: readonly [number, number];
  readonly prevCell?: readonly [number, number] | null;
  readonly elevation?: Float32Array | null;
  readonly existingGaugeCount: number;
  readonly existingGaugeIds?: readonly string[];
  readonly existingBuildingIds?: readonly number[];
  readonly existingBuildings?: readonly BuildingFootprintLike[];
  readonly existingDefenceIds?: readonly string[];
  readonly invert?: boolean;
}

export interface BuildBrushOutcome {
  readonly commands: readonly EditorBrushCommand[];
  readonly nextGaugePendingStart: readonly [number, number] | null;
  readonly nextDefencePendingStart?: readonly [number, number] | null;
  readonly rejectionReason?: string;
  readonly conflictBuildingId?: number;
}

const clampInt = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, Math.round(v)));

/** Resolves the nearest domain boundary edge when sourceSide is 'auto'. */
export function resolveBoundarySide(
  cellX: number, cellY: number, nx: number, ny: number, preference: EditorBrushConfig['sourceSide'],
): BoundarySpec['side'] {
  if (preference !== 'auto') return preference;
  const distN = cellY;
  const distS = ny - 1 - cellY;
  const distW = cellX;
  const distE = nx - 1 - cellX;
  const minDist = Math.min(distN, distS, distW, distE);
  if (minDist === distW) return 'W';
  if (minDist === distE) return 'E';
  return minDist === distN ? 'N' : 'S';
}

/** Builds a valid BoundarySpec anchored near the clicked cell along the resolved domain edge. */
export function buildBoundarySpecForClick(
  grid: GridConfig, config: EditorBrushConfig, cell: readonly [number, number], elevation?: Float32Array | null,
): BoundarySpec {
  const x = clampInt(cell[0], 0, grid.nx - 1);
  const y = clampInt(cell[1], 0, grid.ny - 1);
  const side = resolveBoundarySide(x, y, grid.nx, grid.ny, config.sourceSide);
  const sideLen = side === 'N' || side === 'S' ? grid.nx : grid.ny;
  const center = side === 'N' || side === 'S' ? x : y;
  const span = Math.max(1, Math.min(sideLen, Math.round(config.sourceSpanCells)));
  const rangeStart = clampInt(center - Math.floor((span - 1) / 2), 0, Math.max(0, sideLen - span));
  const rangeEnd = clampInt(rangeStart + span - 1, rangeStart, sideLen - 1);

  if (config.sourceType === 'inflow') {
    const qVal = Math.max(0, Number.isFinite(config.sourceValue) ? config.sourceValue : 0);
    return { side, rangeStart, rangeEnd, type: 'inflow', series: [{ tSec: 0, value: qVal }] };
  }
  if (config.sourceType === 'fixed_stage') {
    const bedZ = elevation && elevation.length === grid.nx * grid.ny ? (elevation[cellIndex(grid.nx, x, y)] ?? 0) : 0;
    const offset = Math.max(0, Number.isFinite(config.sourceValue) ? config.sourceValue : 1);
    return { side, rangeStart, rangeEnd, type: 'fixed_stage', series: [{ tSec: 0, value: Math.round((bedZ + offset) * 100) / 100 }] };
  }
  return { side, rangeStart, rangeEnd, type: config.sourceType };
}

const CUSTOM_GAUGE_ID_RE = /^custom-gauge-(\d+)$/;

/** Computes the next collision-free numeric suffix for a custom virtual gauging station. */
export function nextCustomGaugeNumber(existingGaugeIds?: readonly string[], existingGaugeCount = 0): number {
  const idSet = new Set(existingGaugeIds ?? []);
  let maxSuffix = 0;
  for (const id of idSet) {
    const m = CUSTOM_GAUGE_ID_RE.exec(id);
    if (m) { const n = Number(m[1]); if (Number.isFinite(n) && n > maxSuffix) maxSuffix = n; }
  }
  let candidate = Math.max(maxSuffix, existingGaugeCount, idSet.size) + 1;
  while (idSet.has(`custom-gauge-${candidate}`)) candidate++;
  return candidate;
}

function makeGaugeSpec(
  ax: number, ay: number, bx: number, by: number, label: string, existingCount: number, existingGaugeIds?: readonly string[],
): GaugeStationSpec {
  const num = nextCustomGaugeNumber(existingGaugeIds, existingCount);
  const trimmed = label.trim();
  return { id: `custom-gauge-${num}`, labelKey: trimmed.length > 0 ? trimmed : 'gauge.customDefault', cellsA: [ax, ay], cellsB: [bx, by] };
}

/** Builds a virtual gauging station transect from two clicked points (or auto-expands a single point). */
export function buildGaugeSpecFromPoints(
  grid: GridConfig, start: readonly [number, number], end: readonly [number, number],
  config: EditorBrushConfig, existingGaugeCount: number, existingGaugeIds?: readonly string[],
): GaugeStationSpec {
  const x0 = clampInt(start[0], 0, grid.nx - 1); const y0 = clampInt(start[1], 0, grid.ny - 1);
  const x1 = clampInt(end[0], 0, grid.nx - 1); const y1 = clampInt(end[1], 0, grid.ny - 1);
  if (x0 === x1 && y0 === y1) {
    const half = Math.max(1, Math.floor(Math.max(2, config.gaugeSpanCells) / 2));
    const ay = clampInt(y0 - half, 0, grid.ny - 1); const by = clampInt(y0 + half, 0, grid.ny - 1);
    if (ay !== by) return makeGaugeSpec(x0, ay, x0, by, config.gaugeLabel, existingGaugeCount, existingGaugeIds);
    const ax = clampInt(x0 - half, 0, grid.nx - 1); const bx = clampInt(x0 + half, 0, grid.nx - 1);
    return makeGaugeSpec(ax, y0, bx === ax ? Math.min(grid.nx - 1, ax + 1) : bx, y0, config.gaugeLabel, existingGaugeCount, existingGaugeIds);
  }
  return makeGaugeSpec(x0, y0, x1, y1, config.gaugeLabel, existingGaugeCount, existingGaugeIds);
}

function sampleElev(elevation: Float32Array | null | undefined, nx: number, ny: number, x: number, y: number): number {
  if (!elevation || elevation.length !== nx * ny) return 0;
  return elevation[cellIndex(nx, clampInt(x, 0, nx - 1), clampInt(y, 0, ny - 1))] ?? 0;
}

/** Builds thin sub-grid barrier commands along a cell path (or single cell face). */
export function buildBarrierCommandsForStroke(
  grid: GridConfig, config: EditorBrushConfig, cell: readonly [number, number],
  prevCell?: readonly [number, number] | null, elevation?: Float32Array | null,
): EditorBrushCommand[] {
  const { nx, ny } = grid;
  const cx = clampInt(cell[0], 0, nx - 1);
  const cy = clampInt(cell[1], 0, ny - 1);
  const heightM = Math.max(0.1, Number.isFinite(config.barrierHeightM) ? config.barrierHeightM : 2.0);
  const commands: EditorBrushCommand[] = [];
  const seen = new Set<string>();

  const pushFace = (axis: 'x' | 'y', fx: number, fy: number): void => {
    const key = `${axis}:${fx}:${fy}`;
    if (seen.has(key)) return;
    seen.add(key);
    let crestM = NO_BARRIER;
    if (!config.barrierErase) {
      const zA = axis === 'x' ? sampleElev(elevation, nx, ny, fx - 1, fy) : sampleElev(elevation, nx, ny, fx, fy - 1);
      const zB = sampleElev(elevation, nx, ny, fx, fy);
      crestM = Math.round((Math.max(zA, zB) + heightM) * 100) / 100;
    }
    commands.push({ kind: 'draw_barrier', axis, x: fx, y: fy, crestM });
  };

  if (!prevCell || (prevCell[0] === cx && prevCell[1] === cy)) {
    pushFace('x', Math.min(nx, cx + 1), cy);
    return commands;
  }

  const px = clampInt(prevCell[0], 0, nx - 1);
  const py = clampInt(prevCell[1], 0, ny - 1);
  const dx = cx - px;
  const dy = cy - py;
  const steps = Math.max(Math.abs(dx), Math.abs(dy));
  const horiz = Math.abs(dx) >= Math.abs(dy);
  for (let s = 0; s <= steps; s++) {
    const t = steps === 0 ? 1 : s / steps;
    const gx = clampInt(px + dx * t, 0, nx - 1);
    const gy = clampInt(py + dy * t, 0, ny - 1);
    if (horiz) pushFace('y', gx, Math.min(ny, gy + 1));
    else pushFace('x', Math.min(nx, gx + 1), gy);
  }
  return commands;
}

/** Interpolates intermediate cells along a pointer drag stroke so fast drags leave no brush gaps. */
export function interpolateStrokeCells(
  from: readonly [number, number] | null, to: readonly [number, number], stepSpacingCells: number,
): Array<readonly [number, number]> {
  if (!from) return [to];
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const dist = Math.hypot(dx, dy);
  const spacing = Math.max(1, stepSpacingCells);
  if (dist < spacing) return [];
  const count = Math.max(1, Math.floor(dist / spacing));
  const pts: Array<readonly [number, number]> = [];
  for (let i = 1; i <= count; i++) {
    const t = i / count;
    pts.push([Math.round(from[0] + dx * t), Math.round(from[1] + dy * t)]);
  }
  return pts;
}

/** Converts a 3D terrain cell interaction + active EditorBrushConfig into typed EditorBrushCommand(s). */
export function buildBrushCommandsForCell(ctx: BuildBrushContext): BuildBrushOutcome {
  const { grid, config, cell, prevCell, elevation, existingGaugeCount, invert } = ctx;
  const cx = clampInt(cell[0], 0, grid.nx - 1);
  const cy = clampInt(cell[1], 0, grid.ny - 1);
  const radius = Math.max(MIN_BRUSH_RADIUS_CELLS, Math.min(MAX_BRUSH_RADIUS_CELLS, config.radiusCells));

  switch (config.activeTool) {
    case 'navigate':
      return { commands: [], nextGaugePendingStart: null };
    case 'raise_lower': {
      const mag = Math.max(0.05, Math.abs(config.deltaM));
      const isRaise = config.raiseLowerMode === 'raise';
      const sign = (invert ? !isRaise : isRaise) ? 1 : -1;
      return { commands: [{ kind: 'raise_lower', centerX: cx, centerY: cy, radiusCells: radius, deltaM: sign * mag }], nextGaugePendingStart: null };
    }
    case 'smooth':
      return {
        commands: [{ kind: 'smooth', centerX: cx, centerY: cy, radiusCells: radius, strength: Math.max(0.05, Math.min(1, config.smoothStrength)) }],
        nextGaugePendingStart: null,
      };
    case 'carve_river':
      return { commands: [{ kind: 'carve_river', centerX: cx, centerY: cy, radiusCells: radius, depthM: Math.max(0.05, Math.abs(config.carveDepthM)) }], nextGaugePendingStart: null };
    case 'paint_soil':
      return {
        commands: [{ kind: 'paint_soil', centerX: cx, centerY: cy, radiusCells: radius, layers: adaptSoilLayersToCount(config.soilLayers, grid.nLayers) }],
        nextGaugePendingStart: null,
      };
    case 'paint_landuse':
      return {
        commands: [{ kind: 'paint_landuse', centerX: cx, centerY: cy, radiusCells: radius, landuseId: config.vegType, vegType: config.vegType, vegAgeYears: Math.max(0, config.vegAgeYears) }],
        nextGaugePendingStart: null,
      };
    case 'place_source':
      return { commands: [{ kind: 'place_source', boundary: buildBoundarySpecForClick(grid, config, [cx, cy], elevation) }], nextGaugePendingStart: null };
    case 'place_gauge': {
      if (!config.gaugePendingStart) return { commands: [], nextGaugePendingStart: [cx, cy] };
      const gauge = buildGaugeSpecFromPoints(
        grid,
        config.gaugePendingStart,
        [cx, cy],
        config,
        existingGaugeCount,
        ctx.existingGaugeIds,
      );
      return { commands: [{ kind: 'place_gauge', gauge }], nextGaugePendingStart: null };
    }
    case 'draw_barrier':
      return { commands: buildBarrierCommandsForStroke(grid, config, [cx, cy], prevCell, elevation), nextGaugePendingStart: null };
    case 'place_building': {
      const bRes = buildPlaceBuildingOutcome(
        grid, config, [cx, cy], elevation, ctx.existingBuildings, ctx.existingBuildingIds,
      );
      if (!bRes.command) {
        return {
          commands: [],
          nextGaugePendingStart: null,
          nextDefencePendingStart: null,
          rejectionReason: `Cell (${cx}, ${cy}) overlaps existing building #${bRes.conflictBuildingId}.`,
          ...(bRes.conflictBuildingId !== null ? { conflictBuildingId: bRes.conflictBuildingId } : {}),
        };
      }
      return {
        commands: [bRes.command],
        nextGaugePendingStart: null,
        nextDefencePendingStart: null,
      };
    }
    case 'place_defence': {
      const defOutcome = buildPlaceDefenceOutcome(grid, config, [cx, cy], ctx.existingDefenceIds);
      return {
        commands: defOutcome.commands,
        nextGaugePendingStart: null,
        nextDefencePendingStart: defOutcome.nextDefencePendingStart,
      };
    }
  }
}
