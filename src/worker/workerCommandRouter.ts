import { type BoundarySpec } from '../core/engine/computeBackend';
import { type SimEngine } from '../core/engine/simEngine';
import { type GaugeStationSpec } from '../core/hydro/gauges';
import { type ScenarioFileV1 } from '../io/scenarioTypes';
import { applyEditorBrush } from './brushApplier';
import { markCarvedChannelCells } from './channelMaskPacker';
import { type FrameBufferPool } from './framePacker';
import { type InspectionWorkerState } from './inspectionState';
import { type EditorBrushCommand, type RenderFrameTransfer, type WorkerCommand } from './protocol';
import { type V2WorkerState } from './v2WorkerState';

/** Narrow callback surface owned by SimWorkerRuntime and delegated to the command router. */
export interface WorkerCommandRouterHost {
  readonly inspection: InspectionWorkerState;
  getActiveScenario(): ScenarioFileV1 | null;
  getEngine(): SimEngine | null;
  requireEngine(): SimEngine;
  requireV2(): V2WorkerState;
  getPool(): FrameBufferPool | null;
  getBoundaries(): BoundarySpec[];
  setBoundaries(next: BoundarySpec[]): void;
  getGauges(): GaugeStationSpec[];
  setGauges(next: GaugeStationSpec[]): void;
  getChannelMask(): Uint8Array | null;
  incrementTerrainRevision(): void;
  loadScenario(raw: ScenarioFileV1, isReset: boolean): void;
  setComputePreference(preference: unknown): void;
  setRunState(running: boolean, speedMultiplier: number): void;
  stepOnce(dtMaxSec?: number): void;
  emitFrameOrTelemetry(stepMs: number, forceUpdates?: boolean): void;
  emitInspectionImmediate(): void;
}

function routeBrushCommand(host: WorkerCommandRouterHost, brush: EditorBrushCommand): void {
  const engine = host.requireEngine();
  if (brush.kind === 'place_source') {
    const next = [...host.getBoundaries(), brush.boundary];
    engine.setBoundaries(next);
    host.setBoundaries(next);
    host.emitFrameOrTelemetry(0, false);
    return;
  }
  if (brush.kind === 'place_gauge') {
    const next = [...host.getGauges(), brush.gauge];
    engine.setGauges(next);
    host.setGauges(next);
    host.emitFrameOrTelemetry(0, false);
    return;
  }
  if (brush.kind === 'place_building') {
    host.requireV2().placeBuilding(engine, brush);
    host.incrementTerrainRevision();
    host.emitFrameOrTelemetry(0, true);
    return;
  }
  if (brush.kind === 'remove_building') {
    if (host.requireV2().removeBuilding(engine, brush.buildingId)) host.incrementTerrainRevision();
    host.emitFrameOrTelemetry(0, true);
    return;
  }
  const v2 = host.requireV2();
  const res = applyEditorBrush(engine, brush, v2.defenceSystem);
  engine.markDrainageCellsDirty(); // land-cover edits change which cells drain into the sewer
  const mask = host.getChannelMask();
  if (brush.kind === 'carve_river' && mask) {
    markCarvedChannelCells(mask, engine.arena.config.nx, engine.arena.config.ny, brush.centerX, brush.centerY, brush.radiusCells);
  }
  v2.invalidateDamageCache();
  if (res.massResetNeeded) engine.resetMassLedger();
  if (res.terrainChanged) host.incrementTerrainRevision();
  host.emitFrameOrTelemetry(0, true);
}

/** Dispatches a single WorkerCommand against SimWorkerRuntime state (extracted to keep runtime < 250 lines). */
export function routeWorkerCommand(host: WorkerCommandRouterHost, cmd: WorkerCommand): void {
  switch (cmd.type) {
    case 'LOAD_SCENARIO':
      host.loadScenario(cmd.scenario, false);
      break;
    case 'RESET_SCENARIO': {
      const active = host.getActiveScenario();
      if (!active) throw new Error('No active scenario loaded to reset.');
      host.loadScenario(active, true);
      break;
    }
    case 'SET_COMPUTE_BACKEND':
      host.setComputePreference(cmd.preference);
      break;
    case 'SET_RUN_STATE':
      host.setRunState(cmd.running, cmd.speedMultiplier);
      break;
    case 'STEP_ONCE':
      host.stepOnce(cmd.dtMaxSec);
      break;
    case 'SET_SEASON':
      host.requireEngine().setSeason(cmd.season, true);
      host.emitFrameOrTelemetry(0, true);
      break;
    case 'SET_HYETOGRAPH':
      host.requireEngine().setHyetograph(cmd.hyetograph);
      if (cmd.boundaries) {
        host.requireEngine().setBoundaries(cmd.boundaries);
        host.setBoundaries([...cmd.boundaries]);
      }
      host.emitFrameOrTelemetry(0, true);
      break;
    case 'SET_BUDGET_CAP':
      host.requireV2().setBudgetCap(cmd.budgetCapEur);
      host.emitFrameOrTelemetry(0, true);
      break;
    case 'SET_DRAINAGE':
      host.requireEngine().setDrainageCapacity(cmd.capacityMmPerHr);
      host.emitFrameOrTelemetry(0, true);
      break;
    case 'SET_SNOW_INIT':
      host.requireV2().setSnowInit(host.requireEngine(), cmd.snowInitMm);
      host.emitFrameOrTelemetry(0, true);
      break;
    case 'SET_ROI_CONFIG':
      host.requireV2().setRoiConfig(cmd.baseline, cmd.returnPeriodMode);
      host.emitFrameOrTelemetry(0, true);
      break;
    case 'SET_MAP_LAYER': {
      const changed = host.inspection.setMapLayer(cmd.mode);
      if (changed && host.getEngine()) {
        host.emitFrameOrTelemetry(0, false);
      }
      break;
    }
    case 'SET_INSPECTION':
      host.inspection.setInspectRect(cmd.rect, host.getEngine()?.arena ?? null);
      if (host.getEngine()) host.emitInspectionImmediate();
      break;
    case 'APPLY_BRUSH':
      routeBrushCommand(host, cmd.brush);
      break;
    case 'RETURN_FRAME_BUFFER':
      host.getPool()?.release(cmd.buffers as RenderFrameTransfer);
      break;
  }
}
