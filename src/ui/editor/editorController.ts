import { type BoundarySpec } from '../../core/engine/computeBackend';
import { type GaugeStationSpec } from '../../core/hydro/gauges';
import { validateHyetograph, type StormHyetograph } from '../../core/hydro/hyetograph';
import { type SoilLayerTemplate } from '../../core/state/soilProfiles';
import { type BarrierVisualKind } from '../../renderer/instancedPlacement';
import { type EditorBrushCommand } from '../../worker/protocol';
import { type SimWorkerClient } from '../../worker/workerClient';
import { rebindHydrographHyetograph } from '../charts/hydrographSeries';
import {
  patchEditorSoilLayer,
  type SceneControllerTarget,
  type SimUiState,
} from '../simControllerState';
import { buildBrushCommandsForCell, interpolateStrokeCells } from './brushCommands';
import {
  buildSoilPresetLayers,
  getToolPreviewRadius,
  isDragPaintTool,
  type EditorBrushConfig,
  type EditorToolId,
  type SoilPresetId,
} from './editorTypes';
import { type BuildingRecordV1, type DefenceRecordV1 } from '../../io/scenarioTypes';
import { recomputeEstimatedBoundaries } from '../../io/openData/riverRecompute';
import {
  applyBrushToScenarioBuffer,
  buildInstancedOverlayFromBuffer,
  cloneDefenceRecord,
  type EditableScenarioBuffer,
} from './scenarioSync';

export interface EditorDispatchContext {
  readonly worker: SimWorkerClient;
  readonly renderer: SceneControllerTarget;
  readonly getState: () => SimUiState;
  readonly getBuffer: () => EditableScenarioBuffer | null;
  readonly updateState: (patch: Partial<SimUiState>) => void;
  readonly hoverAtNdc: (ndcX: number, ndcY: number) => readonly [number, number] | null;
  readonly onToolSelected?: (tool: EditorToolId) => void;
  readonly onBrushDispatched?: (brush: EditorBrushCommand) => void;
}

interface PendingBrushRollback {
  readonly prevGauges: readonly GaugeStationSpec[];
  readonly prevBoundaries: readonly BoundarySpec[];
  readonly prevBuildings: readonly BuildingRecordV1[];
  readonly prevDefences: readonly DefenceRecordV1[];
  readonly prevManualEdits: boolean;
}

/**
 * Stateful stroke & brush coordinator delegated by SimController.
 * Handles optimistic mirror sync, FIFO worker-error rollback, and Node-testable brush dispatch.
 */
export class EditorSessionCoordinator {
  private readonly ctx: EditorDispatchContext;
  private readonly pendingRollbacks: PendingBrushRollback[] = [];
  private strokeActive = false;
  private lastStrokeCell: readonly [number, number] | null = null;

  constructor(ctx: EditorDispatchContext) {
    this.ctx = ctx;
  }

  setTool(activeTool: EditorToolId): void {
    this.endStroke();
    const state = this.ctx.getState();
    const editor: EditorBrushConfig = {
      ...state.editor,
      activeTool,
      gaugePendingStart: null,
      defencePendingStart: null,
    };
    this.ctx.renderer.setPrimaryOrbitEnabled?.(activeTool === 'navigate');
    this.ctx.renderer.setHoveredCell?.(state.hoveredCell, getToolPreviewRadius(editor));
    this.ctx.updateState({ editor });
    this.ctx.onToolSelected?.(activeTool);
  }

  updateConfig(patch: Partial<EditorBrushConfig>): void {
    const state = this.ctx.getState();
    const editor: EditorBrushConfig = { ...state.editor, ...patch };
    if (patch.activeTool !== undefined) {
      this.ctx.renderer.setPrimaryOrbitEnabled?.(editor.activeTool === 'navigate');
    }
    this.ctx.renderer.setHoveredCell?.(state.hoveredCell, getToolPreviewRadius(editor));
    this.ctx.updateState({ editor });
    if (patch.activeTool !== undefined) this.ctx.onToolSelected?.(editor.activeTool);
  }

  setSoilLayer(layerIdx: number, patch: Partial<SoilLayerTemplate>): void {
    const state = this.ctx.getState();
    const soilLayers = patchEditorSoilLayer(state.editor.soilLayers, layerIdx, patch);
    this.ctx.updateState({ editor: { ...state.editor, soilLayers } });
  }

  applySoilPreset(presetId: SoilPresetId): void {
    const state = this.ctx.getState();
    const nLayers = state.activeScenario?.grid.nLayers ?? state.editor.soilLayers.length;
    this.ctx.updateState({
      editor: { ...state.editor, soilLayers: buildSoilPresetLayers(presetId, nLayers) },
    });
  }

  confirmPendingBrush(): void {
    if (this.pendingRollbacks.length > 0) this.pendingRollbacks.shift();
  }

  clearPendingRollbacks(): void {
    this.pendingRollbacks.length = 0;
  }

  /** Rolls back the earliest unconfirmed gauge/boundary edit after a Worker ERROR event. */
  rollbackLastBrush(): boolean {
    const entry = this.pendingRollbacks.shift();
    const state = this.ctx.getState();
    const buf = this.ctx.getBuffer();
    if (!entry || !state.activeScenario || !buf) return false;

    buf.gauges.splice(0, buf.gauges.length, ...entry.prevGauges);
    buf.boundaries.splice(0, buf.boundaries.length, ...entry.prevBoundaries);
    buf.buildings.splice(0, buf.buildings.length, ...entry.prevBuildings);
    buf.defences.splice(0, buf.defences.length, ...entry.prevDefences);
    buf.manualEditsApplied = entry.prevManualEdits;
    this.ctx.renderer.instancedLayers?.setSceneOverlay(buildInstancedOverlayFromBuffer(buf, state.season, state.v2));
    this.ctx.updateState({
      activeScenario: {
        ...state.activeScenario,
        boundaries: [...buf.boundaries],
        gauges: [...buf.gauges],
      },
      boundaryCount: buf.boundaries.length,
      hasManualEdits: buf.manualEditsApplied,
    });
    return true;
  }

  applyBrushCommand(brush: EditorBrushCommand, barrierKind?: BarrierVisualKind): void {
    const state = this.ctx.getState();
    const buf = this.ctx.getBuffer();
    if (!state.activeScenario || !buf) return;

    const needsRollback =
      brush.kind === 'place_gauge' || brush.kind === 'place_source' ||
      brush.kind === 'place_building' || brush.kind === 'remove_building' ||
      brush.kind === 'apply_defence' || brush.kind === 'remove_defence' ||
      brush.kind === 'toggle_mobile_barrier';
    const rollbackSnapshot: PendingBrushRollback | null = needsRollback
      ? {
          prevGauges: [...buf.gauges],
          prevBoundaries: [...buf.boundaries],
          prevBuildings: buf.buildings.map((b) => ({ ...b, footprintCells: b.footprintCells.map(([x, y]) => [x, y] as const) })),
          prevDefences: buf.defences.map(cloneDefenceRecord),
          prevManualEdits: buf.manualEditsApplied,
        }
      : null;

    let flags;
    try {
      flags = applyBrushToScenarioBuffer(buf, brush, barrierKind ?? state.editor.barrierKind);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.ctx.updateState({ notice: { kind: 'error', code: 'editor_error', detail } });
      return;
    }

    if (rollbackSnapshot) this.pendingRollbacks.push(rollbackSnapshot);
    if (flags.overlayDirty) {
      this.ctx.renderer.instancedLayers?.setSceneOverlay(buildInstancedOverlayFromBuffer(buf, state.season, state.v2));
    }
    const nextScenario = flags.scenarioMetaDirty
      ? { ...state.activeScenario, boundaries: [...buf.boundaries], gauges: [...buf.gauges] }
      : state.activeScenario;
    this.ctx.updateState({
      activeScenario: nextScenario,
      boundaryCount: buf.boundaries.length,
      barrierCount: buf.barriers.size,
      hasManualEdits: true,
    });
    this.ctx.worker.applyBrush(brush);
    this.ctx.onBrushDispatched?.(brush);
  }

  applyAtCell(
    cell: readonly [number, number],
    options: { readonly prevCell?: readonly [number, number] | null; readonly invert?: boolean } = {},
  ): boolean {
    const state = this.ctx.getState();
    const buf = this.ctx.getBuffer();
    if (!state.activeScenario || !buf) return false;
    const outcome = buildBrushCommandsForCell({
      grid: buf.grid, config: state.editor, cell, prevCell: options.prevCell, elevation: buf.elevation,
      existingGaugeCount: buf.gauges.length, existingGaugeIds: buf.gauges.map((g) => g.id),
      existingBuildingIds: buf.buildings.map((b) => b.id),
      existingBuildings: state.v2 ? state.v2.buildings : buf.buildings,
      existingDefenceIds: buf.defences.map((d) => d.id), invert: options.invert,
    });
    if (outcome.rejectionReason) {
      if (typeof console !== 'undefined') console.warn('[HydroSim] Editor rejection:', outcome.rejectionReason);
      if (outcome.conflictBuildingId !== undefined) {
        this.ctx.renderer.instancedLayers?.setHighlightedBuilding?.(outcome.conflictBuildingId);
        this.ctx.updateState({
          notice: { kind: 'info', code: 'building_overlap', detail: outcome.rejectionReason, buildingId: outcome.conflictBuildingId },
        });
      } else {
        this.ctx.updateState({ notice: { kind: 'error', code: 'editor_error', detail: outcome.rejectionReason } });
      }
      return false;
    }
    const nextDefStart = outcome.nextDefencePendingStart ?? null;
    if (outcome.nextGaugePendingStart !== state.editor.gaugePendingStart || nextDefStart !== state.editor.defencePendingStart) {
      this.ctx.updateState({ editor: { ...state.editor, gaugePendingStart: outcome.nextGaugePendingStart, defencePendingStart: nextDefStart } });
    }
    for (const cmd of outcome.commands) this.applyBrushCommand(cmd, state.editor.barrierKind);
    return outcome.commands.length > 0 || outcome.nextGaugePendingStart !== null || nextDefStart !== null;
  }

  beginStroke(ndcX: number, ndcY: number, invert = false): boolean {
    const state = this.ctx.getState();
    if (state.editor.activeTool === 'navigate') return false;
    const cell = this.ctx.hoverAtNdc(ndcX, ndcY);
    if (!cell) {
      if (state.editor.gaugePendingStart || state.editor.defencePendingStart) {
        this.ctx.updateState({ notice: { kind: 'info', code: 'off_map_click', detail: 'Click inside terrain bounds.' } });
      }
      return false;
    }
    this.strokeActive = isDragPaintTool(state.editor.activeTool);
    this.lastStrokeCell = cell;
    return this.applyAtCell(cell, { prevCell: null, invert });
  }

  continueStroke(ndcX: number, ndcY: number, invert = false): boolean {
    const cell = this.ctx.hoverAtNdc(ndcX, ndcY);
    if (!this.strokeActive || !cell) return false;
    const state = this.ctx.getState();
    const spacing = state.editor.activeTool === 'draw_barrier'
      ? 1
      : Math.max(1, Math.floor(state.editor.radiusCells * 0.4));
    const steps = interpolateStrokeCells(this.lastStrokeCell, cell, spacing);
    if (steps.length === 0) return false;
    let prev = this.lastStrokeCell;
    for (const pt of steps) {
      this.applyAtCell(pt, { prevCell: prev, invert });
      prev = pt;
    }
    this.lastStrokeCell = prev;
    return true;
  }

  endStroke(): void {
    this.strokeActive = false;
    this.lastStrokeCell = null;
  }

  setHyetograph(hyetograph: StormHyetograph): void {
    const state = this.ctx.getState();
    const buf = this.ctx.getBuffer();
    if (!state.activeScenario || !buf) return;
    try {
      validateHyetograph(hyetograph);
      const copy: StormHyetograph = { segments: hyetograph.segments.map((s) => ({ ...s })) };
      buf.hyetograph = copy;
      buf.manualEditsApplied = true;
      // Rivers from outside were estimated for a rain: a new rain brings new upstream water (Session 25.3).
      const rivers = recomputeEstimatedBoundaries(buf.boundaries, copy);
      if (rivers) buf.boundaries.splice(0, buf.boundaries.length, ...rivers);
      const reboundHydrograph = rebindHydrographHyetograph(state.hydrograph, copy);
      this.ctx.updateState({
        activeScenario: { ...state.activeScenario, hyetograph: copy, ...(rivers ? { boundaries: [...rivers] } : {}) },
        hyetograph: copy,
        hydrograph: reboundHydrograph,
        hasManualEdits: true,
      });
      this.ctx.worker.setHyetograph(copy, rivers ?? undefined);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.ctx.updateState({ notice: { kind: 'error', code: 'hyetograph_error', detail } });
    }
  }
}
