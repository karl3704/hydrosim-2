import { validateHyetograph, type StormHyetograph } from '../../core/hydro/hyetograph';
import { type SoilLayerTemplate } from '../../core/state/soilProfiles';
import { type BarrierVisualKind } from '../../renderer/instancedPlacement';
import { type EditorBrushCommand } from '../../worker/protocol';
import { type SimWorkerClient } from '../../worker/workerClient';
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
import {
  applyBrushToScenarioBuffer,
  buildInstancedOverlayFromBuffer,
  type EditableScenarioBuffer,
} from './scenarioSync';

export interface EditorDispatchContext {
  readonly worker: SimWorkerClient;
  readonly renderer: SceneControllerTarget;
  readonly getState: () => SimUiState;
  readonly getBuffer: () => EditableScenarioBuffer | null;
  readonly updateState: (patch: Partial<SimUiState>) => void;
  readonly hoverAtNdc: (ndcX: number, ndcY: number) => readonly [number, number] | null;
}

/**
 * Stateful stroke & brush coordinator delegated by SimController.
 * Keeps SimController compact while preserving 100% Node-testable editor behavior.
 */
export class EditorSessionCoordinator {
  private readonly ctx: EditorDispatchContext;
  private strokeActive = false;
  private lastStrokeCell: readonly [number, number] | null = null;

  constructor(ctx: EditorDispatchContext) {
    this.ctx = ctx;
  }

  setTool(activeTool: EditorToolId): void {
    this.endStroke();
    const state = this.ctx.getState();
    const editor: EditorBrushConfig = { ...state.editor, activeTool, gaugePendingStart: null };
    this.ctx.renderer.setPrimaryOrbitEnabled?.(activeTool === 'navigate');
    this.ctx.renderer.setHoveredCell?.(state.hoveredCell, getToolPreviewRadius(editor));
    this.ctx.updateState({ editor });
  }

  updateConfig(patch: Partial<EditorBrushConfig>): void {
    const state = this.ctx.getState();
    const editor: EditorBrushConfig = { ...state.editor, ...patch };
    if (patch.activeTool !== undefined) {
      this.ctx.renderer.setPrimaryOrbitEnabled?.(editor.activeTool === 'navigate');
    }
    this.ctx.renderer.setHoveredCell?.(state.hoveredCell, getToolPreviewRadius(editor));
    this.ctx.updateState({ editor });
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

  applyBrushCommand(brush: EditorBrushCommand, barrierKind?: BarrierVisualKind): void {
    const state = this.ctx.getState();
    const buf = this.ctx.getBuffer();
    if (!state.activeScenario || !buf) return;
    this.ctx.worker.applyBrush(brush);
    const flags = applyBrushToScenarioBuffer(buf, brush, barrierKind ?? state.editor.barrierKind);
    if (flags.overlayDirty) {
      this.ctx.renderer.instancedLayers?.setSceneOverlay(buildInstancedOverlayFromBuffer(buf, state.season));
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
  }

  applyAtCell(
    cell: readonly [number, number],
    options: { readonly prevCell?: readonly [number, number] | null; readonly invert?: boolean } = {},
  ): boolean {
    const state = this.ctx.getState();
    const buf = this.ctx.getBuffer();
    if (!state.activeScenario || !buf) return false;
    const outcome = buildBrushCommandsForCell({
      grid: buf.grid,
      config: state.editor,
      cell,
      prevCell: options.prevCell,
      elevation: buf.elevation,
      existingGaugeCount: buf.gauges.length,
      invert: options.invert,
    });
    if (outcome.nextGaugePendingStart !== state.editor.gaugePendingStart) {
      this.ctx.updateState({ editor: { ...state.editor, gaugePendingStart: outcome.nextGaugePendingStart } });
    }
    for (const cmd of outcome.commands) {
      this.applyBrushCommand(cmd, state.editor.barrierKind);
    }
    return outcome.commands.length > 0 || outcome.nextGaugePendingStart !== null;
  }

  beginStroke(ndcX: number, ndcY: number, invert = false): boolean {
    const state = this.ctx.getState();
    if (state.editor.activeTool === 'navigate') return false;
    const cell = this.ctx.hoverAtNdc(ndcX, ndcY);
    if (!cell) return false;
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
      this.ctx.worker.setHyetograph(copy);
      this.ctx.updateState({
        activeScenario: { ...state.activeScenario, hyetograph: copy },
        hyetograph: copy,
        hasManualEdits: true,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.ctx.updateState({ notice: { kind: 'error', code: 'hyetograph_error', detail } });
    }
  }
}
