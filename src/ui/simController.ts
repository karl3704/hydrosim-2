import { type Season } from '../core/state/vegetationSpecs';
import { deserializeScenario, serializeScenario } from '../io/scenarioCodec';
import { type ScenarioFileV1 } from '../io/scenarioTypes';
import { DEFAULT_PRESET_ID, createPresetScenario, type PresetId } from '../presets/presetRegistry';
import { type PresetGridOverride } from '../presets/proceduralHelpers';
import { type QualityPresetId } from '../renderer/rendererContracts';
import { type WorkerEvent } from '../worker/protocol';
import { type SimWorkerClient } from '../worker/workerClient';
import { clampUiSpeedMultiplier } from './formatters';
import { buildExportScenario, extractInstancedOverlayFromScenario, shouldWarnRamBudget } from './scenarioOverlay';
import {
  createInitialUiState,
  mergeGaugePeaks,
  type ControllerNotice,
  type GaugePeakRecord,
  type SceneControllerTarget,
  type SimUiState,
  type SimUiStateListener,
} from './simControllerState';

export type { ControllerNotice, GaugePeakRecord, SceneControllerTarget, SimUiState, SimUiStateListener };

export interface SimControllerOptions {
  readonly workerClient: SimWorkerClient;
  readonly renderer: SceneControllerTarget;
  readonly initialQuality?: QualityPresetId;
}

/**
 * Headless UI controller coordinating SimWorkerClient <-> SceneManager:
 * - Zero-copy RendererBridge Transferable ping-pong frame recycling
 * - Preset & ScenarioFileV1 JSON loading with InstancedLayers overlay sync
 * - Playback, speed (1x..3600x), step, reset, quality & season controls
 */
export class SimController {
  private readonly worker: SimWorkerClient;
  private readonly renderer: SceneControllerTarget;
  private readonly listeners = new Set<SimUiStateListener>();
  private readonly unsubscribeWorker: () => void;
  private disposed = false;
  private state: SimUiState;

  constructor(options: SimControllerOptions) {
    this.worker = options.workerClient;
    this.renderer = options.renderer;
    const initialQuality = options.initialQuality ?? 'pi5';
    this.renderer.setQualityPreset(initialQuality);
    this.state = createInitialUiState(initialQuality);
    this.unsubscribeWorker = this.worker.onEvent((event) => this.handleWorkerEvent(event));
  }

  getState(): SimUiState { return this.state; }

  subscribe(listener: SimUiStateListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private updateState(patch: Partial<SimUiState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener(this.state);
  }

  mountCanvas(canvas: HTMLCanvasElement): void {
    if (this.disposed) return;
    try {
      this.renderer.mount(canvas);
      if (this.state.webglError !== null) this.updateState({ webglError: null });
    } catch (err) {
      this.updateState({ webglError: err instanceof Error ? err.message : String(err) });
    }
  }

  resizeViewport(width: number, height: number): void {
    if (!this.disposed && width > 0 && height > 0) this.renderer.resize(width, height);
  }

  loadPreset(presetId: PresetId = DEFAULT_PRESET_ID, gridOverride?: PresetGridOverride): void {
    if (!this.disposed) this.loadScenarioInternal(createPresetScenario(presetId, gridOverride), presetId, null);
  }

  importScenarioJson(json: string): ScenarioFileV1 | null {
    if (this.disposed) return null;
    try {
      const scenario = deserializeScenario(json);
      this.loadScenarioInternal(scenario, null, {
        kind: 'info', code: 'imported', detail: scenario.name.en, localizedName: scenario.name,
      });
      return scenario;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.updateState({ notice: { kind: 'error', code: 'import_error', detail } });
      return null;
    }
  }

  exportScenarioJson(pretty = true): { readonly json: string; readonly scenario: ScenarioFileV1 } | null {
    if (this.disposed || !this.state.activeScenario) return null;
    try {
      const scenario = buildExportScenario(this.state.activeScenario, this.state.season);
      const json = serializeScenario(scenario, pretty);
      const sizeKb = (json.length / 1024).toFixed(1);
      this.updateState({
        notice: { kind: 'info', code: 'exported', detail: scenario.name.en, localizedName: scenario.name, sizeKb },
      });
      return { json, scenario };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.updateState({ notice: { kind: 'error', code: 'export_error', detail } });
      return null;
    }
  }

  togglePlayPause(): void { this.setRunning(!this.state.running); }

  setRunning(running: boolean): void {
    if (this.disposed || !this.state.activeScenario) return;
    this.updateState({ running });
    this.worker.setRunState(running, this.state.speedMultiplier);
  }

  setSpeedMultiplier(multiplier: number): void {
    if (this.disposed) return;
    const clamped = clampUiSpeedMultiplier(multiplier);
    this.updateState({ speedMultiplier: clamped });
    if (this.state.activeScenario) this.worker.setRunState(this.state.running, clamped);
  }

  stepOnce(dtMaxSec?: number): void {
    if (this.disposed || !this.state.activeScenario) return;
    if (this.state.running) {
      this.updateState({ running: false });
      this.worker.setRunState(false, this.state.speedMultiplier);
    }
    this.worker.stepOnce(dtMaxSec);
  }

  resetScenario(): void {
    if (this.disposed || !this.state.activeScenario) return;
    const scenario = this.state.activeScenario;
    this.renderer.instancedLayers?.setSceneOverlay(extractInstancedOverlayFromScenario(scenario, scenario.season));
    this.returnHeldRendererFrame();
    this.updateState({ loading: true, running: false, season: scenario.season, gaugePeaks: {}, notice: null });
    this.worker.resetScenario();
  }

  setSeason(season: Season): void {
    if (this.disposed || season === this.state.season) return;
    this.updateState({ season });
    this.renderer.instancedLayers?.setSeason(season);
    if (this.state.activeScenario) this.worker.setSeason(season);
  }

  setQuality(quality: QualityPresetId): void {
    if (this.disposed) return;
    this.renderer.setQualityPreset(quality);
    this.updateState({ quality });
  }

  focusTerrain(): void { if (!this.disposed) this.renderer.focusTerrain?.(); }

  handlePointerHover(ndcX: number, ndcY: number): readonly [number, number] | null {
    if (this.disposed) return null;
    const cell = this.renderer.raycastCell(ndcX, ndcY);
    this.renderer.setHoveredCell?.(cell);
    const prev = this.state.hoveredCell;
    if (prev?.[0] !== cell?.[0] || prev?.[1] !== cell?.[1]) this.updateState({ hoveredCell: cell });
    return cell;
  }

  clearPointerHover(): void {
    if (this.disposed) return;
    this.renderer.setHoveredCell?.(null);
    if (this.state.hoveredCell !== null) this.updateState({ hoveredCell: null });
  }

  clearNotice(): void { if (this.state.notice !== null) this.updateState({ notice: null }); }

  private loadScenarioInternal(
    scenario: ScenarioFileV1,
    presetId: PresetId | null,
    notice: ControllerNotice | null,
  ): void {
    this.renderer.instancedLayers?.setSceneOverlay(extractInstancedOverlayFromScenario(scenario, scenario.season));
    this.returnHeldRendererFrame();
    this.updateState({
      activeScenario: scenario, activePresetId: presetId, loading: true, running: false,
      season: scenario.season, gaugePeaks: {}, hoveredCell: null,
      ramWarning: shouldWarnRamBudget(scenario.grid), notice,
    });
    this.worker.loadScenario(scenario);
  }

  private returnHeldRendererFrame(): void {
    const held = this.renderer.releaseHeldFrame?.() ?? null;
    if (held) {
      try { this.worker.returnFrameBuffer(held); } catch { /* ignore stale/disposed buffer */ }
    }
  }

  private handleWorkerEvent(event: WorkerEvent): void {
    if (this.disposed) return;
    switch (event.type) {
      case 'SCENARIO_LOADED':
        this.updateState({
          loading: false, running: false, terrainRevision: event.terrainRevision,
          telemetry: event.telemetry, gaugePeaks: mergeGaugePeaks({}, event.telemetry),
        });
        break;
      case 'FRAME': {
        const previous = this.renderer.applyFrame(event.frame);
        if (previous !== null) this.worker.returnFrameBuffer(previous);
        this.updateState({
          loading: false, terrainRevision: event.frame.terrainRevision,
          frameCount: this.state.frameCount + 1, telemetry: event.telemetry,
          gaugePeaks: mergeGaugePeaks(this.state.gaugePeaks, event.telemetry),
        });
        break;
      }
      case 'TELEMETRY':
        this.updateState({ telemetry: event.telemetry, gaugePeaks: mergeGaugePeaks(this.state.gaugePeaks, event.telemetry) });
        break;
      case 'RUN_STATE':
        this.updateState({ running: event.running, speedMultiplier: clampUiSpeedMultiplier(event.speedMultiplier) });
        break;
      case 'ERROR':
        this.updateState({ loading: false, running: false, notice: { kind: 'error', code: 'worker_error', detail: event.message } });
        break;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeWorker();
    this.returnHeldRendererFrame();
    this.renderer.dispose();
    this.worker.dispose();
    this.listeners.clear();
  }
}
