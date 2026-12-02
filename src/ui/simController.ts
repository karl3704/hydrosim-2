import { type StormHyetograph } from '../core/hydro/hyetograph';
import { type SoilLayerTemplate } from '../core/state/soilProfiles';
import { type Season } from '../core/state/vegetationSpecs';
import { deserializeScenario, serializeScenario } from '../io/scenarioCodec';
import { type ScenarioFileV1 } from '../io/scenarioTypes';
import { DEFAULT_PRESET_ID, createPresetScenario, type PresetId } from '../presets/presetRegistry';
import { type PresetGridOverride } from '../presets/proceduralHelpers';
import { DEFAULT_CURTAIN_EXAGGERATION } from '../renderer/geologyCurtainGeometry';
import { type BarrierVisualKind } from '../renderer/instancedPlacement';
import { type QualityPresetId } from '../renderer/rendererContracts';
import { type EditorBrushCommand, type WorkerEvent } from '../worker/protocol';
import { type SimWorkerClient } from '../worker/workerClient';
import { DEFAULT_HYDROGRAPH_MAX_SAMPLES, createHydrographBuffer } from './charts/hydrographSeries';
import { EditorSessionCoordinator } from './editor/editorController';
import {
  adaptSoilLayersToCount, getToolPreviewRadius,
  type EditorBrushConfig, type EditorToolId, type SoilPresetId,
} from './editor/editorTypes';
import { materializeScenarioFromBuffer } from './editor/scenarioExport';
import {
  buildInstancedOverlayFromBuffer, createEditableScenarioBuffer, syncBufferFromFrame,
  type EditableScenarioBuffer,
} from './editor/scenarioSync';
import { clampUiSpeedMultiplier } from './formatters';
import { shouldWarnRamBudget } from './scenarioOverlay';
import {
  buildTelemetryPatch, createInitialUiState,
  type ControllerNotice, type GaugePeakRecord, type SceneControllerTarget,
  type SimUiState, type SimUiStateListener,
} from './simControllerState';

export type { ControllerNotice, GaugePeakRecord, SceneControllerTarget, SimUiState, SimUiStateListener };

export interface SimControllerOptions {
  readonly workerClient: SimWorkerClient;
  readonly renderer: SceneControllerTarget;
  readonly initialQuality?: QualityPresetId;
}

/**
 * Headless UI controller coordinating SimWorkerClient <-> SceneManager:
 * - Zero-copy RendererBridge Transferable ping-pong frame recycling with loadEpoch fencing
 * - Preset, ScenarioFileV1 JSON, No-Code 3D Editor & Storm Hyetograph synchronization
 */
export class SimController {
  private readonly worker: SimWorkerClient;
  private readonly renderer: SceneControllerTarget;
  private readonly editorCoordinator: EditorSessionCoordinator;
  private readonly listeners = new Set<SimUiStateListener>();
  private readonly unsubscribeWorker: () => void;
  private scenarioBuf: EditableScenarioBuffer | null = null;
  private activeLoadEpoch = 0;
  private pendingLoadCount = 0;
  private disposed = false;
  private state: SimUiState;

  constructor(options: SimControllerOptions) {
    this.worker = options.workerClient;
    this.renderer = options.renderer;
    const initialQuality = options.initialQuality ?? 'pi5';
    this.renderer.setQualityPreset(initialQuality);
    this.state = {
      ...createInitialUiState(initialQuality),
      curtainExaggeration: this.renderer.getCurtainExaggeration?.() ?? DEFAULT_CURTAIN_EXAGGERATION,
    };
    this.editorCoordinator = new EditorSessionCoordinator({
      worker: this.worker, renderer: this.renderer,
      getState: () => this.state, getBuffer: () => this.scenarioBuf,
      updateState: (patch) => this.updateState(patch),
      hoverAtNdc: (x, y) => this.handlePointerHover(x, y),
    });
    this.unsubscribeWorker = this.worker.onEvent((event) => this.handleWorkerEvent(event));
  }

  getState(): SimUiState { return this.state; }
  getActiveLoadEpoch(): number { return this.activeLoadEpoch; }
  subscribe(listener: SimUiStateListener): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private updateState(patch: Partial<SimUiState>): void { this.state = { ...this.state, ...patch }; for (const l of this.listeners) l(this.state); }

  mountCanvas(canvas: HTMLCanvasElement): void {
    if (this.disposed) return;
    try {
      this.renderer.mount(canvas);
      this.renderer.setPrimaryOrbitEnabled?.(this.state.editor.activeTool === 'navigate');
      if (this.state.webglError !== null) this.updateState({ webglError: null });
    } catch (err) { this.updateState({ webglError: err instanceof Error ? err.message : String(err) }); }
  }

  resizeViewport(width: number, height: number): void { if (!this.disposed && width > 0 && height > 0) this.renderer.resize(width, height); }
  loadPreset(presetId: PresetId = DEFAULT_PRESET_ID, gridOverride?: PresetGridOverride): void {
    if (!this.disposed) this.loadScenarioInternal(createPresetScenario(presetId, gridOverride), presetId, null);
  }

  importScenarioJson(json: string): ScenarioFileV1 | null {
    if (this.disposed) return null;
    try {
      const scenario = deserializeScenario(json);
      this.loadScenarioInternal(scenario, null, { kind: 'info', code: 'imported', detail: scenario.name.en, localizedName: scenario.name });
      return scenario;
    } catch (err) {
      this.updateState({ notice: { kind: 'error', code: 'import_error', detail: err instanceof Error ? err.message : String(err) } });
      return null;
    }
  }

  exportScenarioJson(pretty = true): { readonly json: string; readonly scenario: ScenarioFileV1 } | null {
    if (this.disposed || !this.state.activeScenario || !this.scenarioBuf) return null;
    try {
      const scenario = materializeScenarioFromBuffer(this.scenarioBuf, this.state.activeScenario, this.state.season);
      const json = serializeScenario(scenario, pretty);
      this.updateState({ activeScenario: scenario, notice: { kind: 'info', code: 'exported', detail: scenario.name.en, localizedName: scenario.name, sizeKb: (json.length / 1024).toFixed(1) } });
      return { json, scenario };
    } catch (err) {
      this.updateState({ notice: { kind: 'error', code: 'export_error', detail: err instanceof Error ? err.message : String(err) } });
      return null;
    }
  }

  togglePlayPause(): void { this.setRunning(!this.state.running); }
  setRunning(running: boolean): void { if (!this.disposed && this.state.activeScenario) { this.updateState({ running }); this.worker.setRunState(running, this.state.speedMultiplier); } }
  setSpeedMultiplier(multiplier: number): void {
    if (this.disposed) return;
    const clamped = clampUiSpeedMultiplier(multiplier);
    this.updateState({ speedMultiplier: clamped });
    if (this.state.activeScenario) this.worker.setRunState(this.state.running, clamped);
  }
  stepOnce(dtMaxSec?: number): void {
    if (this.disposed || !this.state.activeScenario) return;
    if (this.state.running) { this.updateState({ running: false }); this.worker.setRunState(false, this.state.speedMultiplier); }
    this.worker.stepOnce(dtMaxSec);
  }

  resetScenario(): void {
    if (this.disposed || !this.state.activeScenario || !this.scenarioBuf) return;
    const base = this.state.activeScenario;
    this.returnHeldRendererFrame();
    if (this.scenarioBuf.manualEditsApplied) {
      this.loadScenarioInternal(materializeScenarioFromBuffer(this.scenarioBuf, base, this.state.season), this.state.activePresetId, null);
      return;
    }
    this.editorCoordinator.clearPendingRollbacks();
    this.pendingLoadCount++;
    this.renderer.instancedLayers?.setSceneOverlay(buildInstancedOverlayFromBuffer(this.scenarioBuf, base.season));
    this.updateState({ loading: true, running: false, season: base.season, gaugePeaks: {}, hydrograph: createHydrographBuffer(DEFAULT_HYDROGRAPH_MAX_SAMPLES, this.scenarioBuf.hyetograph), notice: null });
    this.worker.resetScenario();
  }

  setSeason(season: Season): void {
    if (this.disposed || season === this.state.season) return;
    this.updateState({ season });
    this.renderer.instancedLayers?.setSeason(season);
    if (this.state.activeScenario) this.worker.setSeason(season);
  }

  setQuality(quality: QualityPresetId): void { if (!this.disposed) { this.renderer.setQualityPreset(quality); this.updateState({ quality }); } }
  setEditorTool(tool: EditorToolId): void { if (!this.disposed) this.editorCoordinator.setTool(tool); }
  updateEditorConfig(patch: Partial<EditorBrushConfig>): void { if (!this.disposed) this.editorCoordinator.updateConfig(patch); }
  setEditorSoilLayer(idx: number, patch: Partial<SoilLayerTemplate>): void { if (!this.disposed) this.editorCoordinator.setSoilLayer(idx, patch); }
  applyEditorSoilPreset(presetId: SoilPresetId): void { if (!this.disposed) this.editorCoordinator.applySoilPreset(presetId); }
  applyBrushCommand(brush: EditorBrushCommand, kind?: BarrierVisualKind): void { if (!this.disposed) this.editorCoordinator.applyBrushCommand(brush, kind); }
  applyBrushAtCell(cell: readonly [number, number], opts?: { readonly prevCell?: readonly [number, number] | null; readonly invert?: boolean }): boolean {
    return this.disposed ? false : this.editorCoordinator.applyAtCell(cell, opts);
  }
  beginCanvasStroke(ndcX: number, ndcY: number, invert = false): boolean { return this.disposed ? false : this.editorCoordinator.beginStroke(ndcX, ndcY, invert); }
  continueCanvasStroke(ndcX: number, ndcY: number, invert = false): boolean { return this.disposed ? false : this.editorCoordinator.continueStroke(ndcX, ndcY, invert); }
  endCanvasStroke(): void { this.editorCoordinator.endStroke(); }
  setHyetograph(hyetograph: StormHyetograph): void { if (!this.disposed) this.editorCoordinator.setHyetograph(hyetograph); }
  focusTerrain(): void { if (!this.disposed) this.renderer.focusTerrain?.(); }
  clearNotice(): void { if (this.state.notice !== null) this.updateState({ notice: null }); }

  handlePointerHover(ndcX: number, ndcY: number): readonly [number, number] | null {
    if (this.disposed) return null;
    const cell = this.renderer.raycastCell(ndcX, ndcY);
    this.renderer.setHoveredCell?.(cell, getToolPreviewRadius(this.state.editor));
    const prev = this.state.hoveredCell;
    if (prev?.[0] !== cell?.[0] || prev?.[1] !== cell?.[1]) this.updateState({ hoveredCell: cell });
    return cell;
  }

  clearPointerHover(): void {
    if (this.disposed) return;
    this.editorCoordinator.endStroke(); this.renderer.setHoveredCell?.(null);
    if (this.state.hoveredCell !== null) this.updateState({ hoveredCell: null });
  }

  private loadScenarioInternal(scenario: ScenarioFileV1, presetId: PresetId | null, notice: ControllerNotice | null): void {
    this.editorCoordinator.endStroke();
    this.editorCoordinator.clearPendingRollbacks();
    const buf = createEditableScenarioBuffer(scenario);
    this.scenarioBuf = buf;
    this.renderer.instancedLayers?.setSceneOverlay(buildInstancedOverlayFromBuffer(buf, scenario.season));
    this.returnHeldRendererFrame();
    this.pendingLoadCount++;
    this.updateState({
      activeScenario: scenario, activePresetId: presetId, loading: true, running: false,
      season: scenario.season, gaugePeaks: {},
      hydrograph: createHydrographBuffer(DEFAULT_HYDROGRAPH_MAX_SAMPLES, buf.hyetograph), hoveredCell: null,
      editor: { ...this.state.editor, soilLayers: adaptSoilLayersToCount(scenario.soilTemplates, scenario.grid.nLayers), gaugePendingStart: null },
      hyetograph: buf.hyetograph, boundaryCount: buf.boundaries.length, barrierCount: buf.barriers.size,
      hasManualEdits: buf.manualEditsApplied, ramWarning: shouldWarnRamBudget(scenario.grid), notice,
    });
    this.worker.loadScenario(scenario);
  }

  private returnHeldRendererFrame(): void {
    const held = this.renderer.releaseHeldFrame?.() ?? null;
    if (held) { try { this.worker.returnFrameBuffer(held); } catch { /* ignore stale/disposed buffer */ } }
  }
  private handleWorkerEvent(event: WorkerEvent): void {
    if (this.disposed) return;
    if (event.type === 'SCENARIO_LOADED') {
      this.pendingLoadCount = Math.max(0, this.pendingLoadCount - 1);
      if (this.pendingLoadCount > 0 || event.loadEpoch < this.activeLoadEpoch) return;
      this.activeLoadEpoch = event.loadEpoch;
      this.editorCoordinator.clearPendingRollbacks();
      this.updateState({ loading: false, running: false, terrainRevision: event.terrainRevision, ...buildTelemetryPatch(this.state, event.telemetry, true) });
      return;
    }
    if (event.type === 'ERROR') {
      if (event.commandType === 'LOAD_SCENARIO' || event.commandType === 'RESET_SCENARIO') this.pendingLoadCount = Math.max(0, this.pendingLoadCount - 1);
      else if (event.commandType === 'APPLY_BRUSH' && event.loadEpoch === this.activeLoadEpoch) this.editorCoordinator.rollbackLastBrush();
      this.updateState({ loading: false, running: false, notice: { kind: 'error', code: 'worker_error', detail: event.message } });
      return;
    }
    if (this.pendingLoadCount > 0 || event.loadEpoch !== this.activeLoadEpoch) return;
    if (event.type === 'FRAME') {
      this.editorCoordinator.confirmPendingBrush();
      if (this.scenarioBuf) syncBufferFromFrame(this.scenarioBuf, event.frame);
      const previous = this.renderer.applyFrame(event.frame);
      if (previous !== null) this.worker.returnFrameBuffer(previous);
      this.updateState({ loading: false, terrainRevision: event.frame.terrainRevision, frameCount: this.state.frameCount + 1, ...buildTelemetryPatch(this.state, event.telemetry) });
    } else if (event.type === 'TELEMETRY') {
      this.editorCoordinator.confirmPendingBrush();
      this.updateState(buildTelemetryPatch(this.state, event.telemetry));
    } else if (event.type === 'RUN_STATE') {
      this.updateState({ running: event.running, speedMultiplier: clampUiSpeedMultiplier(event.speedMultiplier) });
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.editorCoordinator.endStroke(); this.editorCoordinator.clearPendingRollbacks();
    this.unsubscribeWorker(); this.returnHeldRendererFrame();
    this.renderer.dispose(); this.worker.dispose();
    this.scenarioBuf = null; this.listeners.clear();
  }
}
