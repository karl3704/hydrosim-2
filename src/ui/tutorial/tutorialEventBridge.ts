import { type EditorBrushCommand } from '../../worker/protocol';
import { computeGaugeHydrographMetrics, type HydrographLimbPhase } from '../charts/hydrographMetrics';
import { type SimUiState } from '../simControllerState';
import { type TutorialEvent } from './tutorialTypes';

export type TutorialEventListener = (event: TutorialEvent) => void;

/**
 * Decoupled tutorial event emitter owned by SimController.
 * Translates controller actions, brushes, and telemetry transitions into declarative TutorialEvents.
 */
export class TutorialEventEmitter {
  private readonly listeners = new Set<TutorialEventListener>();
  private lastPhase: HydrographLimbPhase | null = null;
  private lastPhaseEmitSimTime = -Infinity;
  private lastRoiReady = false;

  subscribe(listener: TutorialEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: TutorialEvent): void {
    if (this.listeners.size === 0) return;
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  resetDerived(): void {
    this.lastPhase = null;
    this.lastPhaseEmitSimTime = -Infinity;
    this.lastRoiReady = false;
  }

  emitFromBrush(brush: EditorBrushCommand): void {
    if (brush.kind === 'paint_landuse') {
      this.emit({ type: 'brush_applied', tool: 'paint_landuse', vegType: brush.vegType });
      return;
    }
    if (brush.kind === 'apply_defence') {
      this.emit({ type: 'defence_added', defenceId: brush.defence.id });
      return;
    }
    if (brush.kind === 'toggle_mobile_barrier') {
      this.emit(
        brush.deployed
          ? { type: 'defence_deployed', defenceId: brush.defenceId }
          : { type: 'defence_retracted', defenceId: brush.defenceId },
      );
      return;
    }
    if (
      brush.kind === 'raise_lower' ||
      brush.kind === 'smooth' ||
      brush.kind === 'carve_river' ||
      brush.kind === 'paint_soil' ||
      brush.kind === 'place_source' ||
      brush.kind === 'place_gauge' ||
      brush.kind === 'draw_barrier' ||
      brush.kind === 'place_building'
    ) {
      this.emit({ type: 'brush_applied', tool: brush.kind });
    }
  }

  emitFromTelemetry(state: SimUiState): void {
    if (this.listeners.size === 0) return;
    const simTimeSec = state.telemetry?.simTimeSec;
    if (typeof simTimeSec === 'number' && Number.isFinite(simTimeSec)) {
      this.emit({ type: 'sim_time', simTimeSec });
    }

    const gauges = state.activeScenario?.gauges;
    if (gauges && gauges.length > 0) {
      const metrics = computeGaugeHydrographMetrics(state.hydrograph, gauges[0]!.id);
      const nowSim = typeof simTimeSec === 'number' && Number.isFinite(simTimeSec) ? simTimeSec : 0;
      const activePhase = metrics.phase === 'rising' || metrics.phase === 'peak';
      if (metrics.phase !== this.lastPhase || (activePhase && nowSim - this.lastPhaseEmitSimTime >= 60)) {
        this.lastPhase = metrics.phase;
        this.lastPhaseEmitSimTime = nowSim;
        this.emit({ type: 'phase', phase: metrics.phase });
      }
    }

    const roiReady = state.v2?.roiComparison?.status === 'ready';
    if (roiReady && !this.lastRoiReady) {
      this.lastRoiReady = true;
      this.emit({ type: 'roi_ready' });
    } else if (!roiReady) {
      this.lastRoiReady = false;
    }
  }

  clear(): void {
    this.listeners.clear();
    this.resetDerived();
  }
}
