import { normalizeColumnRect } from '../core/inspect/columnProfile';
import { type ColumnRect, type MapLayerMode } from '../core/inspect/columnTypes';
import { type SurfaceProbeSample } from '../renderer/rendererContracts';
import { type SimWorkerClient } from '../worker/workerClient';
import { getToolPreviewRadius } from './editor/editorTypes';
import { type SceneControllerTarget, type SimUiState } from './simControllerState';

export interface SimInspectCoordinatorHost {
  readonly worker: SimWorkerClient;
  readonly renderer: SceneControllerTarget;
  getState(): SimUiState;
  updateState(patch: Partial<SimUiState>): void;
  endEditorStroke(): void;
}

/**
 * Coordinates analytical map layers, column/area inspection selection, GPU selection preview,
 * and zero-Worker-message surface probing (extracted from SimController to keep it <= 250 lines).
 */
export class SimInspectCoordinator {
  private readonly host: SimInspectCoordinatorHost;

  constructor(host: SimInspectCoordinatorHost) {
    this.host = host;
  }

  setMapLayer(mode: MapLayerMode): void {
    const state = this.host.getState();
    if (mode === state.mapLayer) return;
    this.host.renderer.setMapLayerMode?.(mode);
    this.host.updateState({ mapLayer: mode });
    if (state.activeScenario) {
      this.host.worker.setMapLayer(mode);
    }
  }

  setInspectionRect(rect: ColumnRect | null): void {
    const state = this.host.getState();
    const grid = state.activeScenario?.grid;
    const normalized = rect && grid ? normalizeColumnRect(rect, grid.nx, grid.ny) : rect;
    this.host.renderer.setSelectionRect?.(normalized);
    this.host.updateState({
      inspectionRect: normalized,
      ...(normalized === null ? { inspection: null } : {}),
    });
    if (state.activeScenario) {
      this.host.worker.setInspection(normalized);
    }
  }

  /** Live GPU selection outline during Shift-drag or area-select drag without spamming Worker. */
  previewSelectionRect(rect: ColumnRect | null): void {
    const grid = this.host.getState().activeScenario?.grid;
    const normalized = rect && grid ? normalizeColumnRect(rect, grid.nx, grid.ny) : rect;
    this.host.renderer.setSelectionRect?.(normalized);
  }

  setPrimaryOrbitEnabled(enabled: boolean): void {
    this.host.renderer.setPrimaryOrbitEnabled?.(enabled);
  }

  raycastCell(ndcX: number, ndcY: number): readonly [number, number] | null {
    return this.host.renderer.raycastCell(ndcX, ndcY);
  }

  sampleSurface(x: number, y: number): SurfaceProbeSample | null {
    return this.host.renderer.sampleSurface?.(x, y) ?? null;
  }

  handlePointerHover(ndcX: number, ndcY: number): readonly [number, number] | null {
    const state = this.host.getState();
    const cell = this.host.renderer.raycastCell(ndcX, ndcY);
    const radius = state.editor.activeTool === 'navigate' ? 0 : getToolPreviewRadius(state.editor);
    this.host.renderer.setHoveredCell?.(radius > 0 ? cell : null, radius);
    if (state.hoveredCell?.[0] !== cell?.[0] || state.hoveredCell?.[1] !== cell?.[1]) {
      this.host.updateState({ hoveredCell: cell });
    }
    return cell;
  }

  clearPointerHover(): void {
    this.host.endEditorStroke();
    this.host.renderer.setHoveredCell?.(null);
    if (this.host.getState().hoveredCell !== null) {
      this.host.updateState({ hoveredCell: null });
    }
  }

  clearSelectionOnSwitch(): void {
    this.host.renderer.setSelectionRect?.(null);
  }

  /** Re-synchronizes active mapLayer & inspection selection after a scenario load or reset. */
  syncAfterScenarioLoaded(sameScenario: boolean): void {
    const state = this.host.getState();
    if (state.mapLayer !== 'realistic') {
      this.host.worker.setMapLayer(state.mapLayer);
    }
    if (!sameScenario) {
      this.host.renderer.setSelectionRect?.(null);
      if (state.inspectionRect !== null || state.inspection !== null) {
        this.host.updateState({ inspectionRect: null, inspection: null });
      }
      return;
    }
    this.host.renderer.setSelectionRect?.(state.inspectionRect);
    if (state.inspectionRect) {
      this.host.worker.setInspection(state.inspectionRect);
    }
  }
}
