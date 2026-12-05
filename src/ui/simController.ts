import { type StormHyetograph } from '../core/hydro/hyetograph';
import { type ColumnRect } from '../core/inspect/columnTypes';
import { type SoilLayerTemplate } from '../core/state/soilProfiles';
import { type Season } from '../core/state/vegetationSpecs';
import { type RoiReturnPeriodMode } from '../core/v2/damage';
import {
  buildScenarioFromDem, parseLidarBytes,
  type LidarImportOptions, type LidarImportResult, type RawDemGrid,
} from '../io/lidarImport';
import { deserializeScenario, serializeScenario } from '../io/scenarioCodec';
import { type ScenarioFileV1 } from '../io/scenarioTypes';
import { buildBlankScenario, type BlankMapSpec } from '../presets/blankScenario';
import { DEFAULT_PRESET_ID, createPresetScenario, type PresetId } from '../presets/presetRegistry';
import { type PresetGridOverride } from '../presets/proceduralHelpers';
import { DEFAULT_CURTAIN_EXAGGERATION } from '../renderer/geologyCurtainGeometry';
import { type BarrierVisualKind } from '../renderer/instancedPlacement';
import { type MapLayerMode } from '../renderer/mapLayers';
import { type QualityPresetId, type SurfaceProbeSample } from '../renderer/rendererContracts';
import { type EditorBrushCommand, type V2TelemetrySnapshot, type WorkerEvent } from '../worker/protocol';
import { type SimWorkerClient } from '../worker/workerClient';
import { EditorSessionCoordinator } from './editor/editorController';
import { type EditorBrushConfig, type EditorToolId, type SoilPresetId } from './editor/editorTypes';
import { materializeScenarioFromBuffer } from './editor/scenarioExport';
import { buildInstancedOverlayFromBuffer, createEditableScenarioBuffer, type EditableScenarioBuffer } from './editor/scenarioSync';
import { MAX_UI_DRAINAGE_MM_PER_HR, MAX_UI_SNOW_INIT_MM, clampUiSpeedMultiplier } from './formatters';
import {
  buildLidarImportedNotice, buildScenarioLoadPatch, buildScenarioResetPatch,
  classifyJsonImportError, classifyLidarImportError, dispatchWorkerEvent, safeReturnFrame,
} from './simControllerHelpers';
import { SimInspectCoordinator } from './simControllerInspect';
import {
  buildDamageBaselineRecord, computeBuildingCentroid, computeV2VisualSignature,
  createAchievedSpeedTracker, createInitialUiState, resetAchievedSpeedTracker,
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
 * - Preset, ScenarioFileV1 JSON, local offline LiDAR DEM, 3D Editor, v2 & Column Inspection sync
 */
export class SimController {
  private readonly worker: SimWorkerClient;
  private readonly renderer: SceneControllerTarget;
  private readonly editorCoordinator: EditorSessionCoordinator;
  private readonly inspectCoordinator: SimInspectCoordinator;
  private readonly listeners = new Set<SimUiStateListener>();
  private readonly tutorialEvents = new TutorialEventEmitter();
  private readonly unsubscribeWorker: () => void;
  private readonly speedTracker = createAchievedSpeedTracker();
  private scenarioBuf: EditableScenarioBuffer | null = null;
  private activeLoadEpoch = 0;
  private pendingLoadCount = 0;
  private pendingCameraFocus = false;
  private pendingLoadSameScenario = false;
  private lastV2VisualSig = '';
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
      onToolSelected: (tool) => this.tutorialEvents.emit({ type: 'tool_selected', tool }),
      onBrushDispatched: (brush) => this.tutorialEvents.emitFromBrush(brush),
    });
    this.inspectCoordinator = new SimInspectCoordinator({
      worker: this.worker, renderer: this.renderer,
      getState: () => this.state, updateState: (patch) => this.updateState(patch),
      endEditorStroke: () => this.editorCoordinator.endStroke(),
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
    } catch (err) { this.updateState({ notice: classifyJsonImportError(err) }); return null; }
  }

  loadLidarDem(dem: RawDemGrid, options?: LidarImportOptions): LidarImportResult | null {
    if (this.disposed) return null;
    try {
      const result = buildScenarioFromDem(dem, options);
      this.loadScenarioInternal(result.scenario, null, buildLidarImportedNotice(result));
      return result;
    } catch (err) { this.updateState({ notice: classifyLidarImportError(err) }); return null; }
  }

  /** "New map" wizard: builds a validated blank scenario and loads it like any other scenario. */
  createNewMap(spec: BlankMapSpec): ScenarioFileV1 | null {
    if (this.disposed) return null;
    try {
      const scenario = buildBlankScenario(spec);
      this.loadScenarioInternal(scenario, null, {
        kind: 'info', code: 'new_map_created', detail: scenario.name.en, localizedName: scenario.name,
        gridLabel: `${scenario.grid.nx}×${scenario.grid.ny}`, dxM: scenario.grid.dx.toFixed(1),
      });
      return scenario;
    } catch (err) {
      this.updateState({ notice: { kind: 'error', code: 'editor_error', detail: err instanceof Error ? err.message : String(err) } });
      return null;
    }
  }

  loadOpenDataDem(dem: RawDemGrid, options?: Omit<LidarImportOptions, 'provenanceSource' | 'idPrefix'>): LidarImportResult | null {
    return this.loadLidarDem(dem, { ...options, provenanceSource: 'open-data', idPrefix: 'opendata' });
  }

  async importLidarBytes(filename: string, bytes: ArrayBuffer, options?: LidarImportOptions): Promise<LidarImportResult | null> {
    if (this.disposed) return null;
    try {
      const dem = await parseLidarBytes(filename, bytes, { overrideDxM: options?.overrideDxM });
      if (this.disposed) return null;
      return this.loadLidarDem(dem, { ...options, filename: options?.filename ?? filename });
    } catch (err) {
      if (!this.disposed) this.updateState({ notice: classifyLidarImportError(err) });
      return null;
    }
  }

  reportLidarImportError(err: unknown): void { if (!this.disposed) this.updateState({ notice: classifyLidarImportError(err) }); }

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
      this.updateState({ running, achievedSpeedMultiplier: null, speedLimited: false });
      this.tutorialEvents.emit({ type: 'run_state', running });
      this.worker.setRunState(running, this.state.speedMultiplier);
    }
  }
  setSpeedMultiplier(multiplier: number): void {
    if (this.disposed) return;
    const clamped = clampUiSpeedMultiplier(multiplier);
    resetAchievedSpeedTracker(this.speedTracker);
    this.updateState({ speedMultiplier: clamped, achievedSpeedMultiplier: null, speedLimited: false });
    if (this.state.activeScenario) this.worker.setRunState(this.state.running, clamped);
  }
  stepOnce(dtMaxSec?: number): void {
    if (this.disposed || !this.state.activeScenario) return;
    if (this.state.running) {
      resetAchievedSpeedTracker(this.speedTracker);
      this.updateState({ running: false, achievedSpeedMultiplier: null, speedLimited: false });
      this.worker.setRunState(false, this.state.speedMultiplier);
    }
    this.worker.stepOnce(dtMaxSec);
  }
  resetScenario(): void {
    if (this.disposed || !this.state.activeScenario || !this.scenarioBuf) return;
    const base = this.state.activeScenario;
    safeReturnFrame(this.worker, this.renderer.releaseHeldFrame?.() ?? null);
    this.tutorialEvents.resetDerived();
    if (this.scenarioBuf.manualEditsApplied) {
      this.loadScenarioInternal(materializeScenarioFromBuffer(this.scenarioBuf, base, this.state.season), this.state.activePresetId, null);
      this.tutorialEvents.emit({ type: 'reset' }); return;
    }
    this.editorCoordinator.clearPendingRollbacks(); this.pendingLoadCount++; this.pendingLoadSameScenario = true; this.lastV2VisualSig = '';
    this.renderer.instancedLayers?.setSceneOverlay(buildInstancedOverlayFromBuffer(this.scenarioBuf, base.season));
    this.updateState(buildScenarioResetPatch(base, this.scenarioBuf));
    this.tutorialEvents.emit({ type: 'reset' });
    this.worker.resetScenario();
  }
  setSeason(season: Season): void {
    if (this.disposed || season === this.state.season) return;
    this.updateState({ season }); this.renderer.instancedLayers?.setSeason(season);
    if (this.state.activeScenario) this.worker.setSeason(season);
  }
  setQuality(quality: QualityPresetId): void { if (!this.disposed) { this.renderer.setQualityPreset(quality); this.updateState({ quality }); } }
  setMapLayer(mode: MapLayerMode): void { if (!this.disposed) this.inspectCoordinator.setMapLayer(mode); }
  setInspectionRect(rect: ColumnRect | null): void { if (!this.disposed) this.inspectCoordinator.setInspectionRect(rect); }
  previewSelectionRect(rect: ColumnRect | null): void { if (!this.disposed) this.inspectCoordinator.previewSelectionRect(rect); }
  setPrimaryOrbitEnabled(enabled: boolean): void { if (!this.disposed) this.inspectCoordinator.setPrimaryOrbitEnabled(enabled); }
  raycastCellAtNdc(ndcX: number, ndcY: number): readonly [number, number] | null { return this.disposed ? null : this.inspectCoordinator.raycastCell(ndcX, ndcY); }
  sampleSurfaceAtCell(x: number, y: number): SurfaceProbeSample | null { return this.disposed ? null : this.inspectCoordinator.sampleSurface(x, y); }
  handlePointerHover(ndcX: number, ndcY: number): readonly [number, number] | null { return this.disposed ? null : this.inspectCoordinator.handlePointerHover(ndcX, ndcY); }
  clearPointerHover(): void { if (!this.disposed) this.inspectCoordinator.clearPointerHover(); }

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
  setDrainageMmPerHr(mmPerHr: number): void {
    if (this.disposed || !this.state.activeScenario || !this.scenarioBuf) return;
    const v = Number.isFinite(mmPerHr) ? Math.max(0, Math.min(MAX_UI_DRAINAGE_MM_PER_HR, Math.round(mmPerHr))) : 0;
    this.scenarioBuf.drainageMmPerHr = v; this.scenarioBuf.manualEditsApplied = true;
    this.updateState({ drainageMmPerHr: v, hasManualEdits: true }); this.worker.setDrainage(v);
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
    safeReturnFrame(this.worker, this.renderer.releaseHeldFrame?.() ?? null);
    this.pendingLoadCount++; this.tutorialEvents.resetDerived();
    const sameScenario = this.state.activeScenario?.id === scenario.id;
    this.pendingLoadSameScenario = sameScenario;
    if (!sameScenario) {
      this.pendingCameraFocus = true;
      this.inspectCoordinator.clearSelectionOnSwitch();
    }
    resetAchievedSpeedTracker(this.speedTracker);
    this.updateState(buildScenarioLoadPatch(this.state, scenario, presetId, buf, notice));
    this.worker.loadScenario(scenario);
  }
  private handleWorkerEvent(event: WorkerEvent): void {
    if (this.disposed) return;
    dispatchWorkerEvent({
      worker: this.worker, renderer: this.renderer, editorCoordinator: this.editorCoordinator,
      tutorialEvents: this.tutorialEvents, speedTracker: this.speedTracker,
      getState: () => this.state, getBuffer: () => this.scenarioBuf,
      getActiveLoadEpoch: () => this.activeLoadEpoch, setActiveLoadEpoch: (e) => { this.activeLoadEpoch = e; },
      getPendingLoadCount: () => this.pendingLoadCount, decPendingLoadCount: () => { this.pendingLoadCount = Math.max(0, this.pendingLoadCount - 1); },
      consumePendingCameraFocus: () => { const f = this.pendingCameraFocus; this.pendingCameraFocus = false; return f; },
      consumePendingLoadSameScenario: () => { const s = this.pendingLoadSameScenario; this.pendingLoadSameScenario = false; return s; },
      syncV2Overlay: (v2) => this.syncV2Overlay(v2),
      onScenarioLoadedSync: (same) => this.inspectCoordinator.syncAfterScenarioLoaded(same),
      updateState: (patch) => this.updateState(patch),
    }, event);
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true; this.editorCoordinator.endStroke(); this.editorCoordinator.clearPendingRollbacks();
    this.renderer.setOnUserCameraMove?.(null); this.tutorialEvents.clear();
    this.unsubscribeWorker(); safeReturnFrame(this.worker, this.renderer.releaseHeldFrame?.() ?? null);
    this.renderer.dispose(); this.worker.dispose(); this.scenarioBuf = null; this.listeners.clear();
  }
}
