import { type StormHyetograph } from '../core/hydro/hyetograph';
import { type SoilLayerTemplate } from '../core/state/soilProfiles';
import { type Season } from '../core/state/vegetationSpecs';
import { type RoiReturnPeriodMode } from '../core/v2/damage';
import { deserializeScenario, serializeScenario } from '../io/scenarioCodec';
import { type ScenarioFileV1 } from '../io/scenarioTypes';
import { DEFAULT_PRESET_ID, createPresetScenario, type PresetId } from '../presets/presetRegistry';
import { type PresetGridOverride } from '../presets/proceduralHelpers';
import { DEFAULT_CURTAIN_EXAGGERATION } from '../renderer/geologyCurtainGeometry';
import { type BarrierVisualKind } from '../renderer/instancedPlacement';
import { type QualityPresetId } from '../renderer/rendererContracts';
import {
  type EditorBrushCommand,
  type V2TelemetrySnapshot,
  type WorkerEvent,
} from '../worker/protocol';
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
import { MAX_UI_SNOW_INIT_MM, clampUiSpeedMultiplier } from './formatters';
import { shouldWarnRamBudget } from './scenarioOverlay';
import {
  buildDamageBaselineRecord, buildTelemetryPatch, computeBuildingCentroid, computeV2VisualSignature,
  createAchievedSpeedTracker, createInitialUiState, resetAchievedSpeedTracker, sampleAchievedSpeed,
  type ControllerNotice, type GaugePeakRecord, type SceneControllerTarget,
  type SimUiState, type SimUiStateListener,
} from './simControllerState';
import { TutorialEventEmitter, type TutorialEventListener } from './tutorial/tutorialEventBridge';
import { type TutorialSidebarTabId } from './tutorial/tutorialTypes';

export type { ControllerNotice, GaugePeakRecord, SceneControllerTarget, SimUiState, SimUiStateListener };

export interface SimControllerOptions {
  readonly workerClient: SimWorkerClient;
  readonly renderer: SceneControllerTarget;
  readonly initialQuality?: QualityPresetId;
}

/**
 * Headless UI controller coordinating SimWorkerClient <-> SceneManager:
 * - Zero-copy RendererBridge Transferable ping-pong frame recycling with loadEpoch fencing
 * - Preset, ScenarioFileV1 JSON, No-Code 3D Editor, Storm Hyetograph & v2 visual/budget sync
 */
export class SimController {
  private readonly worker: SimWorkerClient;
  private readonly renderer: SceneControllerTarget;
  private readonly editorCoordinator: EditorSessionCoordinator;
  private readonly listeners = new Set<SimUiStateListener>();
  private readonly tutorialEvents = new TutorialEventEmitter();
  private readonly unsubscribeWorker: () => void;
  private readonly speedTracker = createAchievedSpeedTracker();
  private scenarioBuf: EditableScenarioBuffer | null = null;
  private activeLoadEpoch = 0;
  private pendingLoadCount = 0;
  private pendingCameraFocus = false;
  private lastV2VisualSig = '';
  private disposed = false;
  private state: SimUiState;

  constructor(options: SimControllerOptions) {
    this.worker = options.workerClient; this.renderer = options.renderer;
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
      onToolSelected: (tool) => this.tutorialEvents.emit({ type: 'tool_selected', tool }),
      onBrushDispatched: (brush) => this.tutorialEvents.emitFromBrush(brush),
    });
    this.unsubscribeWorker = this.worker.onEvent((event) => this.handleWorkerEvent(event));
  }

  getState(): SimUiState { return this.state; }
  getActiveLoadEpoch(): number { return this.activeLoadEpoch; }
  subscribe(listener: SimUiStateListener): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  subscribeTutorialEvents(listener: TutorialEventListener): () => void { return this.tutorialEvents.subscribe(listener); }
  notifyCameraMoved(): void { if (!this.disposed) this.tutorialEvents.emit({ type: 'camera_moved' }); }
  notifySidebarTab(tab: TutorialSidebarTabId): void { if (!this.disposed) this.tutorialEvents.emit({ type: 'tab', tab }); }
  private updateState(patch: Partial<SimUiState>): void { this.state = { ...this.state, ...patch }; for (const l of this.listeners) l(this.state); }

  mountCanvas(canvas: HTMLCanvasElement): void {
    if (this.disposed) return;
    try {
      this.renderer.mount(canvas);
      this.renderer.setPrimaryOrbitEnabled?.(this.state.editor.activeTool === 'navigate');
      this.renderer.setOnUserCameraMove?.(() => this.notifyCameraMoved());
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
      const raw = err instanceof Error ? err.message : String(err);
      if (typeof console !== 'undefined') console.warn('[HydroSim] Import error:', raw);
      const code = err instanceof SyntaxError || /JSON|position \d+|Unexpected token/i.test(raw) ? 'import_not_json' : 'import_schema';
      this.updateState({ notice: { kind: 'error', code, detail: raw } }); return null;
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
      this.updateState({ notice: { kind: 'error', code: 'export_error', detail: err instanceof Error ? err.message : String(err) } }); return null;
    }
  }

  togglePlayPause(): void { this.setRunning(!this.state.running); }
  setRunning(running: boolean): void {
    if (!this.disposed && this.state.activeScenario) {
      resetAchievedSpeedTracker(this.speedTracker);
      this.renderer.setSimulationRunning?.(running);
      this.updateState({ running, achievedSpeedMultiplier: null });
      this.tutorialEvents.emit({ type: 'run_state', running });
      this.worker.setRunState(running, this.state.speedMultiplier);
    }
  }
  setSpeedMultiplier(multiplier: number): void {
    if (this.disposed) return;
    const clamped = clampUiSpeedMultiplier(multiplier);
    resetAchievedSpeedTracker(this.speedTracker);
    this.updateState({ speedMultiplier: clamped, achievedSpeedMultiplier: null });
    if (this.state.activeScenario) this.worker.setRunState(this.state.running, clamped);
  }
  stepOnce(dtMaxSec?: number): void {
    if (this.disposed || !this.state.activeScenario) return;
    if (this.state.running) {
      resetAchievedSpeedTracker(this.speedTracker);
      this.updateState({ running: false, achievedSpeedMultiplier: null });
      this.worker.setRunState(false, this.state.speedMultiplier);
    }
    this.worker.stepOnce(dtMaxSec);
  }
  resetScenario(): void {
    if (this.disposed || !this.state.activeScenario || !this.scenarioBuf) return;
    const base = this.state.activeScenario; this.returnHeldRendererFrame();
    this.tutorialEvents.resetDerived();
    if (this.scenarioBuf.manualEditsApplied) {
      this.loadScenarioInternal(materializeScenarioFromBuffer(this.scenarioBuf, base, this.state.season), this.state.activePresetId, null);
      this.tutorialEvents.emit({ type: 'reset' }); return;
    }
    this.editorCoordinator.clearPendingRollbacks(); this.pendingLoadCount++; this.lastV2VisualSig = '';
    this.renderer.instancedLayers?.setSceneOverlay(buildInstancedOverlayFromBuffer(this.scenarioBuf, base.season));
    this.updateState({ loading: true, running: false, season: base.season, gaugePeaks: {}, hydrograph: createHydrographBuffer(DEFAULT_HYDROGRAPH_MAX_SAMPLES, this.scenarioBuf.hyetograph), notice: null });
    this.tutorialEvents.emit({ type: 'reset' });
    this.worker.resetScenario();
  }
  setSeason(season: Season): void {
    if (this.disposed || season === this.state.season) return;
    this.updateState({ season }); this.renderer.instancedLayers?.setSeason(season);
    if (this.state.activeScenario) this.worker.setSeason(season);
  }
  setQuality(quality: QualityPresetId): void { if (!this.disposed) { this.renderer.setQualityPreset(quality); this.updateState({ quality }); } }
  setEditorTool(tool: EditorToolId): void { if (!this.disposed) this.editorCoordinator.setTool(tool); }
  updateEditorConfig(patch: Partial<EditorBrushConfig>): void { if (!this.disposed) this.editorCoordinator.updateConfig(patch); }
  setEditorSoilLayer(idx: number, patch: Partial<SoilLayerTemplate>): void { if (!this.disposed) this.editorCoordinator.setSoilLayer(idx, patch); }
  applyEditorSoilPreset(presetId: SoilPresetId): void { if (!this.disposed) this.editorCoordinator.applySoilPreset(presetId); }
  applyBrushCommand(brush: EditorBrushCommand, kind?: BarrierVisualKind): void { if (!this.disposed) this.editorCoordinator.applyBrushCommand(brush, kind); }
  applyBrushAtCell(cell: readonly [number, number], opts?: { readonly prevCell?: readonly [number, number] | null; readonly invert?: boolean }): boolean { return this.disposed ? false : this.editorCoordinator.applyAtCell(cell, opts); }
  beginCanvasStroke(ndcX: number, ndcY: number, invert = false): boolean { return this.disposed ? false : this.editorCoordinator.beginStroke(ndcX, ndcY, invert); }
  continueCanvasStroke(ndcX: number, ndcY: number, invert = false): boolean { return this.disposed ? false : this.editorCoordinator.continueStroke(ndcX, ndcY, invert); }
  endCanvasStroke(): void { this.editorCoordinator.endStroke(); }
  setHyetograph(hyetograph: StormHyetograph): void { if (!this.disposed) this.editorCoordinator.setHyetograph(hyetograph); }
  focusTerrain(): void { if (!this.disposed) this.renderer.focusTerrain?.(); }
  focusBuilding(buildingId: number): void {
    const center = this.disposed ? null : computeBuildingCentroid(this.state.v2, buildingId);
    if (!center) return;
    this.renderer.instancedLayers?.setHighlightedBuilding?.(buildingId);
    this.renderer.focusCell?.(center[0], center[1], 90);
  }
  setHighlightedDefence(defenceId: string | null): void { if (!this.disposed) this.renderer.instancedLayers?.setHighlightedDefence?.(defenceId); }
  setHighlightedBuilding(buildingId: number | null): void { if (!this.disposed) this.renderer.instancedLayers?.setHighlightedBuilding?.(buildingId); }
  clearNotice(): void { if (this.state.notice !== null) this.updateState({ notice: null }); }
  setBudgetCap(budgetCapEur: number | null): void {
    if (this.disposed) return;
    const valid = budgetCapEur !== null && Number.isFinite(budgetCapEur) && budgetCapEur >= 0 ? budgetCapEur : null;
    this.updateState({ budgetCapEur: valid }); if (this.state.activeScenario) this.worker.setBudgetCap(valid);
  }
  setSnowInitMm(snowInitMm: number): void {
    if (this.disposed || !this.state.activeScenario || !this.scenarioBuf) return;
    const clamped = Number.isFinite(snowInitMm) ? Math.max(0, Math.min(MAX_UI_SNOW_INIT_MM, Math.round(snowInitMm))) : 0;
    this.scenarioBuf.snowInitMm = clamped; this.scenarioBuf.manualEditsApplied = true;
    this.updateState({ snowInitMm: clamped, hasManualEdits: true }); this.worker.setSnowInit(clamped);
    if (clamped === 0) this.tutorialEvents.emit({ type: 'snow_cleared' });
  }
  toggleMobileBarrier(defenceId: string, deployed: boolean): void { this.applyBrushCommand({ kind: 'toggle_mobile_barrier', defenceId, deployed }); }
  removeDefence(defenceId: string): void { this.applyBrushCommand({ kind: 'remove_defence', defenceId }); }
  removeBuilding(buildingId: number): void { this.applyBrushCommand({ kind: 'remove_building', buildingId }); }
  captureDamageBaseline(): void {
    const rec = this.disposed ? null : buildDamageBaselineRecord(this.state, this.activeLoadEpoch);
    if (!rec) return;
    this.updateState({ baselineDamageEur: rec.damageEur, baselineRecord: rec });
    this.tutorialEvents.emit({ type: 'baseline_saved' });
    this.worker.setRoiConfig(rec, this.state.roiReturnPeriodMode);
  }
  clearDamageBaseline(): void {
    if (this.disposed) return;
    this.updateState({ baselineDamageEur: null, baselineRecord: null });
    if (this.state.activeScenario) this.worker.setRoiConfig(null, this.state.roiReturnPeriodMode);
  }
  setRoiReturnPeriod(mode: RoiReturnPeriodMode): void {
    if (this.disposed || mode === this.state.roiReturnPeriodMode) return;
    this.updateState({ roiReturnPeriodMode: mode });
    if (this.state.activeScenario) this.worker.setRoiConfig(this.state.baselineRecord, mode);
  }

  handlePointerHover(ndcX: number, ndcY: number): readonly [number, number] | null {
    if (this.disposed) return null;
    const cell = this.renderer.raycastCell(ndcX, ndcY);
    this.renderer.setHoveredCell?.(cell, getToolPreviewRadius(this.state.editor));
    if (this.state.hoveredCell?.[0] !== cell?.[0] || this.state.hoveredCell?.[1] !== cell?.[1]) this.updateState({ hoveredCell: cell });
    return cell;
  }
  clearPointerHover(): void {
    if (this.disposed) return;
    this.editorCoordinator.endStroke(); this.renderer.setHoveredCell?.(null);
    if (this.state.hoveredCell !== null) this.updateState({ hoveredCell: null });
  }
  private syncV2Overlay(v2: V2TelemetrySnapshot | undefined): void {
    if (!v2 || !this.scenarioBuf) return;
    const sig = computeV2VisualSignature(v2);
    if (sig !== this.lastV2VisualSig) {
      this.lastV2VisualSig = sig;
      this.renderer.instancedLayers?.setSceneOverlay(buildInstancedOverlayFromBuffer(this.scenarioBuf, this.state.season, v2));
    }
  }
  private loadScenarioInternal(scenario: ScenarioFileV1, presetId: PresetId | null, notice: ControllerNotice | null): void {
    this.editorCoordinator.endStroke(); this.editorCoordinator.clearPendingRollbacks();
    const buf = createEditableScenarioBuffer(scenario);
    this.scenarioBuf = buf; this.lastV2VisualSig = '';
    this.renderer.instancedLayers?.setSceneOverlay(buildInstancedOverlayFromBuffer(buf, scenario.season));
    this.returnHeldRendererFrame(); this.pendingLoadCount++; this.tutorialEvents.resetDerived();
    const sameScenario = this.state.activeScenario?.id === scenario.id;
    const nextBaseline = sameScenario ? this.state.baselineRecord : null;
    if (!sameScenario) this.pendingCameraFocus = true;
    resetAchievedSpeedTracker(this.speedTracker);
    this.updateState({
      activeScenario: scenario, activePresetId: presetId, loading: true, running: false,
      achievedSpeedMultiplier: null, season: scenario.season, gaugePeaks: {}, snowInitMm: buf.snowInitMm,
      baselineRecord: nextBaseline, baselineDamageEur: nextBaseline ? nextBaseline.damageEur : null,
      hydrograph: createHydrographBuffer(DEFAULT_HYDROGRAPH_MAX_SAMPLES, buf.hyetograph), hoveredCell: null,
      editor: { ...this.state.editor, soilLayers: adaptSoilLayersToCount(scenario.soilTemplates, scenario.grid.nLayers), gaugePendingStart: null, defencePendingStart: null },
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
      this.activeLoadEpoch = event.loadEpoch; this.editorCoordinator.clearPendingRollbacks(); this.syncV2Overlay(event.v2);
      this.renderer.setSimulationRunning?.(false);
      this.updateState({ loading: false, running: false, terrainRevision: event.terrainRevision, ...buildTelemetryPatch(this.state, event.telemetry, true, event.v2) });
      this.tutorialEvents.emit({ type: 'preset_loaded', presetId: this.state.activePresetId });
      if (this.state.budgetCapEur !== null) this.worker.setBudgetCap(this.state.budgetCapEur);
      if (this.state.baselineRecord && this.state.baselineRecord.scenarioId === event.scenarioId) {
        this.worker.setRoiConfig(this.state.baselineRecord, this.state.roiReturnPeriodMode);
      }
      return;
    }
    if (event.type === 'ERROR') {
      if (event.commandType === 'LOAD_SCENARIO' || event.commandType === 'RESET_SCENARIO') this.pendingLoadCount = Math.max(0, this.pendingLoadCount - 1);
      else if (event.commandType === 'APPLY_BRUSH' && event.loadEpoch === this.activeLoadEpoch) this.editorCoordinator.rollbackLastBrush();
      this.updateState({ loading: false, running: false, notice: { kind: 'error', code: 'worker_error', detail: event.message } }); return;
    }
    if (this.pendingLoadCount > 0 || event.loadEpoch !== this.activeLoadEpoch) return;
    if (event.type === 'FRAME') {
      this.editorCoordinator.confirmPendingBrush(); if (this.scenarioBuf) syncBufferFromFrame(this.scenarioBuf, event.frame);
      this.syncV2Overlay(event.v2);
      let previous = null;
      try { previous = this.renderer.applyFrame(event.frame); } catch (err) {
        try { this.worker.returnFrameBuffer(event.frame); } catch { /* ignore */ }
        this.updateState({ notice: { kind: 'error', code: 'worker_error', detail: err instanceof Error ? err.message : String(err) } }); return;
      }
      if (previous !== null) this.worker.returnFrameBuffer(previous);
      if (this.pendingCameraFocus && event.frame.elevation) { this.pendingCameraFocus = false; this.renderer.focusTerrain?.(); }
      const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const achievedSpeedMultiplier = sampleAchievedSpeed(this.speedTracker, event.telemetry.simTimeSec, nowMs, this.state.running);
      this.updateState({
        loading: false, terrainRevision: event.frame.terrainRevision, frameCount: this.state.frameCount + 1,
        achievedSpeedMultiplier, ...buildTelemetryPatch(this.state, event.telemetry, false, event.v2),
      });
      this.tutorialEvents.emitFromTelemetry(this.state);
    } else if (event.type === 'TELEMETRY') {
      this.editorCoordinator.confirmPendingBrush(); this.syncV2Overlay(event.v2);
      const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const achievedSpeedMultiplier = sampleAchievedSpeed(this.speedTracker, event.telemetry.simTimeSec, nowMs, this.state.running);
      this.updateState({ achievedSpeedMultiplier, ...buildTelemetryPatch(this.state, event.telemetry, false, event.v2) });
      this.tutorialEvents.emitFromTelemetry(this.state);
    } else if (event.type === 'RUN_STATE') {
      if (!event.running) resetAchievedSpeedTracker(this.speedTracker);
      this.renderer.setSimulationRunning?.(event.running);
      this.updateState({
        running: event.running, speedMultiplier: clampUiSpeedMultiplier(event.speedMultiplier),
        ...(event.running ? {} : { achievedSpeedMultiplier: null }),
      });
      this.tutorialEvents.emit({ type: 'run_state', running: event.running });
    }
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true; this.editorCoordinator.endStroke(); this.editorCoordinator.clearPendingRollbacks();
    this.renderer.setOnUserCameraMove?.(null); this.tutorialEvents.clear();
    this.unsubscribeWorker(); this.returnHeldRendererFrame(); this.renderer.dispose(); this.worker.dispose();
    this.scenarioBuf = null; this.listeners.clear();
  }
}
