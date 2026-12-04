import { type SimEngine } from '../core/engine/simEngine';
import { barrierXIndex, barrierYIndex, cellIndex, type SimStateArena } from '../core/state/arena';
import { isDomainEdgeFace } from '../core/state/domainMask';
import { applySoilProfileToCell, SOIL_MATERIAL_IDS, SOIL_MATERIALS } from '../core/state/soilProfiles';
import { markCellActive } from '../core/state/tileMask';
import { VEG_TYPES } from '../core/state/vegetationSpecs';
import { applyVegetationToCell } from '../core/vegetation/interception';
import {
  applyDefence,
  removeDefence,
  setMobileBarrierDeployed,
  updateDefenceBaseVegetationCell,
  type DefenceSystem,
} from '../core/v2/defences';
import {
  applyTerrainDeltaToBaseElevation,
  setBaseBarrierFace,
  setEditedLiveElevation,
} from '../core/v2/faceComposer';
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
  // Map shape (Session 25.1): brushes never touch cells outside the map (they stay empty & sealed).
  const dm = arena.domain.state?.mask ?? null;
  iterateBrushDiskCells(arena.config.nx, arena.config.ny, cx, cy, radius, (x, y, idx, falloff) => {
    if (dm === null || dm[idx] === 1) fn(x, y, idx, falloff);
  });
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
        applyTerrainDeltaToBaseElevation(arena, idx, brush.deltaM * falloff);
        markCellActive(arena, x, y, 'cardinal');
      });
      return { terrainChanged: true, massResetNeeded: false };
    }
    case 'carve_river': {
      const depth = Math.abs(brush.depthM);
      iterateBrushDisk(arena, brush.centerX, brush.centerY, brush.radiusCells, (x, y, idx, falloff) => {
        applyTerrainDeltaToBaseElevation(arena, idx, -depth * falloff);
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
        setEditedLiveElevation(arena, e.idx, e.val);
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
      const sealedMat = SOIL_MATERIALS[SOIL_MATERIAL_IDS.URBAN_SEALED]!;
      const loamMat = SOIL_MATERIALS[SOIL_MATERIAL_IDS.LOAM]!;
      const isUrban = brush.vegType === VEG_TYPES.URBAN;
      let soilChanged = false;
      iterateBrushDisk(arena, brush.centerX, brush.centerY, brush.radiusCells, (x, y, idx) => {
        arena.landuseId[idx] = brush.landuseId & 0xff;
        applyVegetationToCell(arena, idx, brush.vegType, brush.vegAgeYears, season, true);
        updateDefenceBaseVegetationCell(arena, defenceSystem, idx);
        if (isUrban && arena.layerMatId[idx] !== SOIL_MATERIAL_IDS.URBAN_SEALED) {
          arena.layerMatId[idx] = sealedMat.id;
          arena.layerPorosity[idx] = sealedMat.porosity;
          arena.layerKs[idx] = sealedMat.ks;
          arena.layerTheta[idx] = Math.min(arena.layerTheta[idx]!, sealedMat.fieldCapacity);
          arena.cumInfil[idx] = 0;
          soilChanged = true;
        } else if (!isUrban && arena.layerMatId[idx] === SOIL_MATERIAL_IDS.URBAN_SEALED) {
          arena.layerMatId[idx] = loamMat.id;
          arena.layerPorosity[idx] = loamMat.porosity;
          arena.layerKs[idx] = loamMat.ks;
          arena.layerTheta[idx] = loamMat.fieldCapacity;
          arena.cumInfil[idx] = 0;
          soilChanged = true;
        }
        markCellActive(arena, x, y, 'cardinal');
      });
      return { terrainChanged: true, massResetNeeded: soilChanged };
    }
    case 'draw_barrier': {
      if (isDomainEdgeFace(arena, brush.axis, brush.x, brush.y)) return { terrainChanged: false, massResetNeeded: false };
      if (brush.axis === 'x') {
        if (brush.x >= 0 && brush.x <= nx && brush.y >= 0 && brush.y < ny) {
          setBaseBarrierFace(arena, 'x', barrierXIndex(nx, brush.x, brush.y), Math.fround(brush.crestM));
        }
      } else if (brush.x >= 0 && brush.x < nx && brush.y >= 0 && brush.y <= ny) {
        setBaseBarrierFace(arena, 'y', barrierYIndex(nx, brush.x, brush.y), Math.fround(brush.crestM));
      }
      return { terrainChanged: true, massResetNeeded: false };
    }
    case 'place_building':
    case 'remove_building':
      throw new RangeError(`Brush "${brush.kind}" must be routed through V2WorkerState / SimEngine building API.`);
    case 'apply_defence': {
      if (!defenceSystem) throw new RangeError('Cannot apply defence without an active DefenceSystem.');
      applyDefence(arena, defenceSystem, brush.defence, engine.getSeason(), engine.getDepthCarry());
      return { terrainChanged: true, massResetNeeded: false };
    }
    case 'remove_defence': {
      if (!defenceSystem) throw new RangeError('Cannot remove defence without an active DefenceSystem.');
      const removed = removeDefence(arena, defenceSystem, brush.defenceId, engine.getSeason(), engine.getDepthCarry());
      return { terrainChanged: removed, massResetNeeded: false };
    }
    case 'toggle_mobile_barrier': {
      if (!defenceSystem) throw new RangeError('Cannot toggle mobile barrier without an active DefenceSystem.');
      setMobileBarrierDeployed(arena, defenceSystem, brush.defenceId, brush.deployed, engine.getSeason(), engine.getDepthCarry());
      return { terrainChanged: true, massResetNeeded: false };
    }
    case 'place_source':
    case 'place_gauge':
      return { terrainChanged: false, massResetNeeded: false };
  }
}
