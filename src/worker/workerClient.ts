import { type ComputeBackendPreference } from './computeBackendSelect';
import { type BoundarySpec } from '../core/engine/computeBackend';
import { type ColumnRect, type MapLayerMode } from '../core/inspect/columnTypes';
import { type StormHyetograph } from '../core/hydro/hyetograph';
import { type Season } from '../core/state/vegetationSpecs';
import { type RoiReturnPeriodMode } from '../core/v2/damage';
import { type ScenarioFileV1 } from '../io/scenarioTypes';
import { collectReusableTransferables, stripOneShotTerrainBuffers } from './framePacker';
import {
  type DamageBaselineRecord,
  type EditorBrushCommand,
  type RenderFrameTransfer,
  type WorkerCommand,
  type WorkerEvent,
} from './protocol';

/** Minimal Worker port contract implemented by browser Worker and Node test harnesses. */
export interface WorkerPortLike {
  postMessage(message: WorkerCommand, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (ev: MessageEvent<WorkerEvent>) => void): void;
  removeEventListener(type: 'message', listener: (ev: MessageEvent<WorkerEvent>) => void): void;
  terminate(): void;
}

export type WorkerEventListener = (event: WorkerEvent) => void;

/**
 * Typed Main-Thread RPC client for the HydroSim simulation Web Worker.
 * Manages zero-copy Transferable ping-pong buffer return without cloning or SharedArrayBuffer.
 */
export class SimWorkerClient {
  private readonly worker: WorkerPortLike;
  private readonly listeners = new Set<WorkerEventListener>();
  private readonly onMessageBound: (ev: MessageEvent<WorkerEvent>) => void;
  private disposed = false;

  constructor(worker: WorkerPortLike) {
    this.worker = worker;
    this.onMessageBound = (ev: MessageEvent<WorkerEvent>) => {
      const event = ev.data;
      for (const listener of this.listeners) {
        listener(event);
      }
    };
    this.worker.addEventListener('message', this.onMessageBound);
  }

  onEvent(listener: WorkerEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private send(command: WorkerCommand, transfer?: Transferable[]): void {
    if (this.disposed) {
      throw new Error('SimWorkerClient has been disposed.');
    }
    if (transfer && transfer.length > 0) {
      this.worker.postMessage(command, transfer);
    } else {
      this.worker.postMessage(command);
    }
  }

  loadScenario(scenario: ScenarioFileV1): void {
    this.send({ type: 'LOAD_SCENARIO', scenario });
  }

  /** Chooses the SWE compute backend for subsequent loads ('auto' = WebAssembly when available). */
  setComputeBackend(preference: ComputeBackendPreference): void {
    this.send({ type: 'SET_COMPUTE_BACKEND', preference });
  }

  resetScenario(): void {
    this.send({ type: 'RESET_SCENARIO' });
  }

  setRunState(running: boolean, speedMultiplier = 1): void {
    this.send({ type: 'SET_RUN_STATE', running, speedMultiplier });
  }

  stepOnce(dtMaxSec?: number): void {
    this.send(dtMaxSec !== undefined ? { type: 'STEP_ONCE', dtMaxSec } : { type: 'STEP_ONCE' });
  }

  setSeason(season: Season): void {
    this.send({ type: 'SET_SEASON', season });
  }

  setHyetograph(hyetograph: StormHyetograph, boundaries?: readonly BoundarySpec[]): void {
    this.send(boundaries ? { type: 'SET_HYETOGRAPH', hyetograph, boundaries } : { type: 'SET_HYETOGRAPH', hyetograph });
  }

  setBudgetCap(budgetCapEur: number | null): void {
    this.send({ type: 'SET_BUDGET_CAP', budgetCapEur });
  }

  setDrainage(capacityMmPerHr: number): void {
    this.send({ type: 'SET_DRAINAGE', capacityMmPerHr });
  }

  setSnowInit(snowInitMm: number): void {
    this.send({ type: 'SET_SNOW_INIT', snowInitMm });
  }

  setRoiConfig(baseline: DamageBaselineRecord | null, returnPeriodMode: RoiReturnPeriodMode): void {
    this.send({ type: 'SET_ROI_CONFIG', baseline, returnPeriodMode });
  }

  applyBrush(brush: EditorBrushCommand): void {
    this.send({ type: 'APPLY_BRUSH', brush });
  }

  setMapLayer(mode: MapLayerMode): void {
    this.send({ type: 'SET_MAP_LAYER', mode });
  }

  setInspection(rect: ColumnRect | null): void {
    this.send({ type: 'SET_INSPECTION', rect });
  }

  /**
   * Returns a previously received RenderFrameTransfer's reusable TypedArrays back to the Worker
   * via Transferable ownership swap (detaches Main Thread ArrayBuffers immediately).
   */
  returnFrameBuffer(frame: RenderFrameTransfer): void {
    const clean = stripOneShotTerrainBuffers(frame);
    const transfer = collectReusableTransferables(clean);
    this.send({ type: 'RETURN_FRAME_BUFFER', buffers: clean }, transfer);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.worker.removeEventListener('message', this.onMessageBound);
    this.listeners.clear();
    this.worker.terminate();
  }
}

/** Instantiates the browser ES Module simulation Web Worker wrapped in SimWorkerClient. */
export function createSimWorkerClient(): SimWorkerClient {
  const worker = new Worker(new URL('./simWorker.ts', import.meta.url), { type: 'module' });
  const client = new SimWorkerClient(worker as unknown as WorkerPortLike);
  // Diagnostic switch for before/after speed comparisons: `?compute=ts` forces the TypeScript reference kernels.
  const search = typeof location !== 'undefined' ? location.search : '';
  if (new URLSearchParams(search).get('compute') === 'ts') client.setComputeBackend('cpu-ts');
  return client;
}
