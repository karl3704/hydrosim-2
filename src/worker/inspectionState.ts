import { computeColumnProfile, createColumnProfileScratch, normalizeColumnRect } from '../core/inspect/columnProfile';
import {
  type ColumnProfileScratch,
  type ColumnProfileSnapshot,
  type ColumnRect,
  type MapLayerMode,
  type OverlayScalarKind,
} from '../core/inspect/columnTypes';
import {
  computeBedrockDepth,
  computeGroundwaterDepth,
  computeRootZoneSaturation,
} from '../core/inspect/derivedFields';
import { type SimStateArena } from '../core/state/arena';

/** Maximum steady-state inspection emission cadence during continuous playback (4 Hz = 250 ms). */
export const INSPECTION_EMIT_MIN_INTERVAL_MS = 250;

/**
 * Worker-side controller for analytical map layers (soilMoisture / subsurface) and Column Inspector:
 * - Holds active MapLayerMode & selected ColumnRect
 * - Caches static bedrockDepthM per terrainRevision and sends one-shot only when subsurface is active
 * - Throttles ColumnProfileSnapshot updates to <= 4 Hz during playback while emitting immediately on edits/queries
 */
export class InspectionWorkerState {
  private readonly scratch: ColumnProfileScratch = createColumnProfileScratch();
  private mapLayer: MapLayerMode = 'realistic';
  private inspectRect: ColumnRect | null = null;
  private lastInspectWallMs = Number.NEGATIVE_INFINITY;
  private cachedBedrockRevision = -1;
  private lastSentBedrockRevision = -1;
  private cachedBedrock: Float32Array | null = null;

  getMapLayer(): MapLayerMode { return this.mapLayer; }
  getInspectRect(): ColumnRect | null { return this.inspectRect; }

  setMapLayer(mode: MapLayerMode): boolean {
    if (this.mapLayer === mode) return false;
    this.mapLayer = mode;
    return true;
  }

  setInspectRect(rect: ColumnRect | null, arena: SimStateArena | null): void {
    this.inspectRect =
      rect && arena ? normalizeColumnRect(rect, arena.config.nx, arena.config.ny) : rect;
    this.lastInspectWallMs = Number.NEGATIVE_INFINITY;
  }

  /** Resets caches when a scenario is loaded or reset; keeps active mapLayer. */
  resetForScenario(clearSelection: boolean): void {
    this.cachedBedrockRevision = -1;
    this.lastSentBedrockRevision = -1;
    this.cachedBedrock = null;
    this.lastInspectWallMs = Number.NEGATIVE_INFINITY;
    if (clearSelection) this.inspectRect = null;
  }

  getActiveOverlayKind(): OverlayScalarKind | undefined {
    if (this.mapLayer === 'soilMoisture') return 'rootZoneSaturation';
    if (this.mapLayer === 'subsurface') return 'groundwaterDepthM';
    return undefined;
  }

  /** Zero-allocation writer filling the pooled overlayScalar Float32Array for soilMoisture/subsurface. */
  fillOverlayScalar(arena: SimStateArena, kind: OverlayScalarKind, out: Float32Array): void {
    if (kind === 'rootZoneSaturation') {
      computeRootZoneSaturation(arena, out);
    } else {
      computeGroundwaterDepth(arena, out);
    }
  }

  /**
   * Returns a one-shot Float32Array copy of bedrockDepthM ONLY when subsurface layer is active
   * and the current terrainRevision has not yet been sent to the renderer.
   */
  takeOneShotBedrockDepth(arena: SimStateArena, terrainRevision: number): Float32Array | undefined {
    if (this.mapLayer !== 'subsurface') return undefined;
    if (this.lastSentBedrockRevision === terrainRevision) return undefined;
    if (
      this.cachedBedrockRevision !== terrainRevision ||
      !this.cachedBedrock ||
      this.cachedBedrock.length !== arena.cellCount
    ) {
      if (!this.cachedBedrock || this.cachedBedrock.length !== arena.cellCount) {
        this.cachedBedrock = new Float32Array(arena.cellCount);
      }
      computeBedrockDepth(arena, this.cachedBedrock);
      this.cachedBedrockRevision = terrainRevision;
    }
    this.lastSentBedrockRevision = terrainRevision;
    return new Float32Array(this.cachedBedrock);
  }

  /**
   * Computes a ColumnProfileSnapshot when an inspection rect is active, honoring the <= 4 Hz
   * playback throttle unless `force` is true (SET_INSPECTION, APPLY_BRUSH, STEP_ONCE, load/reset).
   */
  maybeComputeInspection(
    arena: SimStateArena,
    nowMs: number,
    force: boolean,
  ): ColumnProfileSnapshot | undefined {
    if (!this.inspectRect) return undefined;
    if (!force && nowMs - this.lastInspectWallMs < INSPECTION_EMIT_MIN_INTERVAL_MS) {
      return undefined;
    }
    this.lastInspectWallMs = nowMs;
    return computeColumnProfile(arena, this.inspectRect, this.scratch);
  }
}
