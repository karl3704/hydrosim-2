import { type SimEngine } from '../core/engine/simEngine';
import { barrierXIndex, barrierYIndex, cellIndex, type SimStateArena } from '../core/state/arena';
import { applySoilProfileToCell } from '../core/state/soilProfiles';
import { markCellActive } from '../core/state/tileMask';
import { applyVegetationToCell } from '../core/vegetation/interception';
import {
  applyDefence,
  createDefenceSystem,
  removeDefence,
  setMobileBarrierDeployed,
  type DefenceSystem,
} from '../core/v2/defences';
import { type EditorBrushCommand } from './protocol';

export interface BrushApplyResult {
  readonly terrainChanged: boolean;
  readonly massResetNeeded: boolean;
}

export interface BrushDiskCell {
  readonly x: number;
  readonly y: number;
  readonly idx: number;
  readonly falloff: number;
}

/** Iterates all cells inside a smoothstep circular brush disk (shared by Worker & UI overlay sync). */
export function iterateBrushDiskCells(
  nx: number,
  ny: number,
  cx: number,
  cy: number,
  radius: number,
  fn: (x: number, y: number, idx: number, falloff: number) => void,
): void {
  const r = Math.max(0.5, radius);
  const r2 = r * r;
  const xMin = Math.max(0, Math.floor(cx - r));
  const xMax = Math.min(nx - 1, Math.ceil(cx + r));
  const yMin = Math.max(0, Math.floor(cy - r));
  const yMax = Math.min(ny - 1, Math.ceil(cy + r));
  for (let y = yMin; y <= yMax; y++) {
    for (let x = xMin; x <= xMax; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const d2 = dx * dx + dy * dy;
      if (d2 > r2) continue;
      const t = 1 - Math.sqrt(d2) / r;
      const falloff = t * t * (3 - 2 * t);
      fn(x, y, cellIndex(nx, x, y), falloff);
    }
  }
}

function iterateBrushDisk(
  arena: SimStateArena,
  cx: number,
  cy: number,
  radius: number,
  fn: (x: number, y: number, idx: number, falloff: number) => void,
): void {
  iterateBrushDiskCells(arena.config.nx, arena.config.ny, cx, cy, radius, fn);
}

/** Applies a typed EditorBrushCommand directly onto the Worker's SimStateArena. */
export function applyEditorBrush(
  engine: SimEngine,
  brush: EditorBrushCommand,
  defenceSystem?: DefenceSystem,
): BrushApplyResult {
  const { arena } = engine;
  const { nx, ny } = arena.config;

  switch (brush.kind) {
    case 'raise_lower': {
      iterateBrushDisk(arena, brush.centerX, brush.centerY, brush.radiusCells, (x, y, idx, falloff) => {
        arena.z[idx] = Math.fround(arena.z[idx]! + brush.deltaM * falloff);
        markCellActive(arena, x, y, 'cardinal');
      });
      return { terrainChanged: true, massResetNeeded: false };
    }
    case 'carve_river': {
      const depth = Math.abs(brush.depthM);
      iterateBrushDisk(arena, brush.centerX, brush.centerY, brush.radiusCells, (x, y, idx, falloff) => {
        arena.z[idx] = Math.fround(arena.z[idx]! - depth * falloff);
        markCellActive(arena, x, y, 'cardinal');
      });
      return { terrainChanged: true, massResetNeeded: false };
    }
    case 'smooth': {
      const strength = Math.max(0, Math.min(1, brush.strength));
      const edits: Array<{ idx: number; val: number; x: number; y: number }> = [];
      iterateBrushDisk(arena, brush.centerX, brush.centerY, brush.radiusCells, (x, y, idx, falloff) => {
        let sum = arena.z[idx]!;
        let cnt = 1;
        if (x > 0) { sum += arena.z[idx - 1]!; cnt++; }
        if (x < nx - 1) { sum += arena.z[idx + 1]!; cnt++; }
        if (y > 0) { sum += arena.z[idx - nx]!; cnt++; }
        if (y < ny - 1) { sum += arena.z[idx + nx]!; cnt++; }
        const avg = sum / cnt;
        edits.push({ idx, x, y, val: Math.fround(arena.z[idx]! + (avg - arena.z[idx]!) * strength * falloff) });
      });
      for (const e of edits) {
        arena.z[e.idx] = e.val;
        markCellActive(arena, e.x, e.y, 'cardinal');
      }
      return { terrainChanged: true, massResetNeeded: false };
    }
    case 'paint_soil': {
      iterateBrushDisk(arena, brush.centerX, brush.centerY, brush.radiusCells, (x, y, idx) => {
        applySoilProfileToCell(arena, idx, brush.layers);
        arena.cumInfil[idx] = 0;
        markCellActive(arena, x, y, 'cardinal');
      });
      return { terrainChanged: true, massResetNeeded: true };
    }
    case 'paint_landuse': {
      const season = engine.getSeason();
      iterateBrushDisk(arena, brush.centerX, brush.centerY, brush.radiusCells, (x, y, idx) => {
        arena.landuseId[idx] = brush.landuseId & 0xff;
        applyVegetationToCell(arena, idx, brush.vegType, brush.vegAgeYears, season, true);
        markCellActive(arena, x, y, 'cardinal');
      });
      return { terrainChanged: true, massResetNeeded: false };
    }
    case 'draw_barrier': {
      if (brush.axis === 'x') {
        if (brush.x >= 0 && brush.x <= nx && brush.y >= 0 && brush.y < ny) {
          arena.barrierX[barrierXIndex(nx, brush.x, brush.y)] = Math.fround(brush.crestM);
          if (brush.x > 0) markCellActive(arena, brush.x - 1, brush.y, 'cardinal');
          if (brush.x < nx) markCellActive(arena, brush.x, brush.y, 'cardinal');
        }
      } else if (brush.x >= 0 && brush.x < nx && brush.y >= 0 && brush.y <= ny) {
        arena.barrierY[barrierYIndex(nx, brush.x, brush.y)] = Math.fround(brush.crestM);
        if (brush.y > 0) markCellActive(arena, brush.x, brush.y - 1, 'cardinal');
        if (brush.y < ny) markCellActive(arena, brush.x, brush.y, 'cardinal');
      }
      return { terrainChanged: true, massResetNeeded: false };
    }
    case 'place_building': {
      for (const [x, y] of brush.cells) {
        if (x >= 0 && x < nx && y >= 0 && y < ny) {
          arena.buildingId[cellIndex(nx, x, y)] = brush.buildingId;
          markCellActive(arena, x, y, 'cardinal');
        }
      }
      return { terrainChanged: true, massResetNeeded: false };
    }
    case 'remove_building': {
      for (let i = 0; i < arena.cellCount; i++) {
        if (arena.buildingId[i] === brush.buildingId) arena.buildingId[i] = -1;
      }
      return { terrainChanged: true, massResetNeeded: false };
    }
    case 'apply_defence': {
      const target = defenceSystem ?? createDefenceSystem(arena);
      applyDefence(arena, target, brush.defence, engine.getSeason());
      return { terrainChanged: true, massResetNeeded: false };
    }
    case 'remove_defence': {
      if (!defenceSystem) throw new RangeError('Cannot remove defence without an active DefenceSystem.');
      const removed = removeDefence(arena, defenceSystem, brush.defenceId, engine.getSeason());
      return { terrainChanged: removed, massResetNeeded: false };
    }
    case 'toggle_mobile_barrier': {
      if (!defenceSystem) throw new RangeError('Cannot toggle mobile barrier without an active DefenceSystem.');
      setMobileBarrierDeployed(arena, defenceSystem, brush.defenceId, brush.deployed, engine.getSeason());
      return { terrainChanged: true, massResetNeeded: false };
    }
    case 'place_source':
    case 'place_gauge':
      return { terrainChanged: false, massResetNeeded: false };
  }
}
