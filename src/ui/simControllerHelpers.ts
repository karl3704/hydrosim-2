import { LidarImportError, type LidarImportResult } from '../io/lidarImport';
import { OpenDataDemError } from '../io/openData/geoBbox';
import { type ScenarioFileV1 } from '../io/scenarioTypes';
import { type PresetId } from '../presets/presetRegistry';
import {
  type RenderFrameTransfer,
  type V2TelemetrySnapshot,
  type WorkerEvent,
} from '../worker/protocol';
import { type SimWorkerClient } from '../worker/workerClient';
import { DEFAULT_HYDROGRAPH_MAX_SAMPLES, createHydrographBuffer } from './charts/hydrographSeries';
import { type EditorSessionCoordinator } from './editor/editorController';
import { adaptSoilLayersToCount } from './editor/editorTypes';
import { syncBufferFromFrame, type EditableScenarioBuffer } from './editor/scenarioSync';
import { clampUiSpeedMultiplier } from './formatters';
import { shouldWarnRamBudget } from './scenarioOverlay';
import {
  buildTelemetryPatch,
  resetAchievedSpeedTracker,
  type AchievedSpeedTracker,
  type ControllerNotice,
  type SceneControllerTarget,
  type SimUiState,
} from './simControllerState';
import { resolveSpeedPace } from './speedPace';
import { type TutorialEventEmitter } from './tutorial/tutorialEventBridge';
import { mergeV2Wire } from './v2SnapshotMerge';

export function getNowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

export function classifyJsonImportError(err: unknown): ControllerNotice {
  const raw = err instanceof Error ? err.message : String(err);
  if (typeof console !== 'undefined') console.warn('[HydroSim] Import error:', raw);
  const code =
    err instanceof SyntaxError || /JSON|position \d+|Unexpected token/i.test(raw)
      ? 'import_not_json'
      : 'import_schema';
  return { kind: 'error', code, detail: raw };
}

export function classifyLidarImportError(err: unknown): ControllerNotice {
  const raw = err instanceof Error ? err.message : String(err);
  if (typeof console !== 'undefined') console.warn('[HydroSim] DEM import error:', raw);
  if (err instanceof OpenDataDemError) return { kind: 'error', code: err.code, detail: raw };
  const code = err instanceof LidarImportError ? err.code : 'lidar_parse_error';
  return { kind: 'error', code, detail: raw };
}

export function buildLidarImportedNotice(result: LidarImportResult): ControllerNotice {
  const { scenario, summary } = result;
  const code = scenario.provenance?.source === 'open-data' ? 'open_data_imported' : 'lidar_imported';
  return {
    kind: 'info',
    code,
    detail: scenario.name.en,
    localizedName: scenario.name,
    gridLabel: `${summary.nx}×${summary.ny}`,
    dxM: summary.dx.toFixed(1),
  };
}

export function buildScenarioLoadPatch(
  prev: SimUiState,
  scenario: ScenarioFileV1,
  presetId: PresetId | null,
  buf: EditableScenarioBuffer,
  notice: ControllerNotice | null,
): Partial<SimUiState> {
  const sameScenario = prev.activeScenario?.id === scenario.id;
  const nextBaseline = sameScenario ? prev.baselineRecord : null;
  return {
    activeScenario: scenario, activePresetId: presetId, loading: true, running: false,
    achievedSpeedMultiplier: null, speedLimited: false, season: scenario.season, gaugePeaks: {}, snowInitMm: buf.snowInitMm, drainageMmPerHr: buf.drainageMmPerHr,
    baselineRecord: nextBaseline, baselineDamageEur: nextBaseline ? nextBaseline.damageEur : null,
    hydrograph: createHydrographBuffer(DEFAULT_HYDROGRAPH_MAX_SAMPLES, buf.hyetograph), hoveredCell: null,
    inspectionRect: sameScenario ? prev.inspectionRect : null,
    inspection: sameScenario ? prev.inspection : null,
    hasShallowBedrock: false,
    editor: {
      ...prev.editor,
      soilLayers: adaptSoilLayersToCount(scenario.soilTemplates, scenario.grid.nLayers),
      gaugePendingStart: null, defencePendingStart: null,
    },
    hyetograph: buf.hyetograph, boundaryCount: buf.boundaries.length, barrierCount: buf.barriers.size,
    hasManualEdits: buf.manualEditsApplied, ramWarning: shouldWarnRamBudget(scenario.grid), notice,
  };
}

export function buildScenarioResetPatch(
  base: ScenarioFileV1,
  buf: EditableScenarioBuffer,
): Partial<SimUiState> {
  return {
    loading: true, running: false, season: base.season, gaugePeaks: {},
    hydrograph: createHydrographBuffer(DEFAULT_HYDROGRAPH_MAX_SAMPLES, buf.hyetograph),
    notice: null,
  };
}

export function safeReturnFrame(worker: SimWorkerClient, frame: RenderFrameTransfer | null): void {
  if (!frame) return;
  try { worker.returnFrameBuffer(frame); } catch { /* ignore stale/disposed buffer */ }
}

export interface WorkerEventDispatchContext {
  readonly worker: SimWorkerClient;
  readonly renderer: SceneControllerTarget;
  readonly editorCoordinator: EditorSessionCoordinator;
  readonly tutorialEvents: TutorialEventEmitter;
  readonly speedTracker: AchievedSpeedTracker;
  getState(): SimUiState;
  getBuffer(): EditableScenarioBuffer | null;
  getActiveLoadEpoch(): number;
  setActiveLoadEpoch(epoch: number): void;
  getPendingLoadCount(): number;
  decPendingLoadCount(): void;
  consumePendingCameraFocus(): boolean;
  consumePendingLoadSameScenario(): boolean;
  syncV2Overlay(v2: V2TelemetrySnapshot | undefined): void;
  onScenarioLoadedSync(sameScenario: boolean): void;
  updateState(patch: Partial<SimUiState>): void;
}

/** Handles all WorkerEvent messages with strict loadEpoch fencing and Transferable buffer recycling. */
export function dispatchWorkerEvent(ctx: WorkerEventDispatchContext, event: WorkerEvent): void {
  if (event.type === 'SCENARIO_LOADED') {
    const v2 = event.v2 ? mergeV2Wire(null, event.v2) : undefined;
    ctx.decPendingLoadCount();
    if (ctx.getPendingLoadCount() > 0 || event.loadEpoch < ctx.getActiveLoadEpoch()) return;
    ctx.setActiveLoadEpoch(event.loadEpoch);
    ctx.editorCoordinator.clearPendingRollbacks();
    ctx.syncV2Overlay(v2);
    ctx.renderer.setSimulationRunning?.(false);
    const prev = ctx.getState();
    ctx.updateState({
      loading: false, running: false, terrainRevision: event.terrainRevision, computeEngine: event.computeEngine ?? null,
      ...buildTelemetryPatch(prev, event.telemetry, true, v2),
    });
    const next = ctx.getState();
    ctx.tutorialEvents.emit({ type: 'preset_loaded', presetId: next.activePresetId });
    if (next.budgetCapEur !== null) ctx.worker.setBudgetCap(next.budgetCapEur);
    if (next.baselineRecord && next.baselineRecord.scenarioId === event.scenarioId) {
      ctx.worker.setRoiConfig(next.baselineRecord, next.roiReturnPeriodMode);
    }
    ctx.onScenarioLoadedSync(ctx.consumePendingLoadSameScenario());
    return;
  }
  if (event.type === 'ERROR') {
    if (event.commandType === 'LOAD_SCENARIO' || event.commandType === 'RESET_SCENARIO') {
      ctx.decPendingLoadCount();
    } else if (event.commandType === 'APPLY_BRUSH' && event.loadEpoch === ctx.getActiveLoadEpoch()) {
      ctx.editorCoordinator.rollbackLastBrush();
    }
    ctx.updateState({ loading: false, running: false, notice: { kind: 'error', code: 'worker_error', detail: event.message } });
    return;
  }
  if (ctx.getPendingLoadCount() > 0 || event.loadEpoch !== ctx.getActiveLoadEpoch()) return;

  if (event.type === 'FRAME') {
    const v2 = event.v2 ? mergeV2Wire(ctx.getState().v2, event.v2) : undefined;
    ctx.editorCoordinator.confirmPendingBrush();
    const buf = ctx.getBuffer();
    if (buf) syncBufferFromFrame(buf, event.frame);
    ctx.syncV2Overlay(v2);
    try {
      const previous = ctx.renderer.applyFrame(event.frame);
      if (previous !== null) ctx.worker.returnFrameBuffer(previous);
    } catch (err) {
      safeReturnFrame(ctx.worker, event.frame);
      ctx.updateState({ notice: { kind: 'error', code: 'worker_error', detail: err instanceof Error ? err.message : String(err) } });
      return;
    }
    if (event.frame.elevation && ctx.consumePendingCameraFocus()) ctx.renderer.focusTerrain?.();
    const prev = ctx.getState();
    const speedPace = resolveSpeedPace(ctx.speedTracker, event.pace, event.telemetry.simTimeSec, getNowMs(), prev.running, prev.speedMultiplier);
    ctx.updateState({
      loading: false, terrainRevision: event.frame.terrainRevision, frameCount: prev.frameCount + 1,
      hasShallowBedrock: ctx.renderer.hasShallowBedrock?.() ?? false,
      ...speedPace, ...buildTelemetryPatch(prev, event.telemetry, false, v2),
      ...(event.inspection !== undefined ? { inspection: event.inspection } : {}),
    });
    ctx.tutorialEvents.emitFromTelemetry(ctx.getState());
  } else if (event.type === 'TELEMETRY') {
    const v2 = event.v2 ? mergeV2Wire(ctx.getState().v2, event.v2) : undefined;
    ctx.editorCoordinator.confirmPendingBrush();
    ctx.syncV2Overlay(v2);
    const prev = ctx.getState();
    const speedPace = resolveSpeedPace(ctx.speedTracker, event.pace, event.telemetry.simTimeSec, getNowMs(), prev.running, prev.speedMultiplier);
    ctx.updateState({
      ...speedPace,
      ...buildTelemetryPatch(prev, event.telemetry, false, v2),
      ...(event.inspection !== undefined ? { inspection: event.inspection } : {}),
    });
    ctx.tutorialEvents.emitFromTelemetry(ctx.getState());
  } else if (event.type === 'RUN_STATE') {
    if (!event.running) resetAchievedSpeedTracker(ctx.speedTracker);
    ctx.renderer.setSimulationRunning?.(event.running);
    ctx.updateState({
      running: event.running,
      speedMultiplier: clampUiSpeedMultiplier(event.speedMultiplier),
      ...(event.running ? {} : { achievedSpeedMultiplier: null, speedLimited: false }),
    });
    ctx.tutorialEvents.emit({ type: 'run_state', running: event.running });
  }
}
