import { type ComputeEngineInfo } from '../worker/computeBackendSelect';
import { type TelemetrySnapshot } from '../core/engine/multiRateScheduler';
import { type ColumnProfileSnapshot, type ColumnRect } from '../core/inspect/columnTypes';
import { type StormHyetograph } from '../core/hydro/hyetograph';
import { type SoilLayerTemplate } from '../core/state/soilProfiles';
import { type Season } from '../core/state/vegetationSpecs';
import { type RoiReturnPeriodMode } from '../core/v2/damage';
import { type UncertaintyBandEur } from '../core/v2/defences';
import { type LocalizedText, type ScenarioFileV1 } from '../io/scenarioTypes';
import { type PresetId } from '../presets/presetRegistry';
import { DEFAULT_CURTAIN_EXAGGERATION } from '../renderer/geologyCurtainGeometry';
import { type InstancedOverlayConfig } from '../renderer/instancedLayers';
import { type MapLayerMode } from '../renderer/mapLayers';
import { type QualityPresetId, type RendererBridge, type SurfaceProbeSample } from '../renderer/rendererContracts';
import { type DamageBaselineRecord, type V2TelemetrySnapshot } from '../worker/protocol';
import {
  DEFAULT_HYDROGRAPH_MAX_SAMPLES,
  createHydrographBuffer,
  recordHydrographTelemetry,
  type HydrographBufferState,
} from './charts/hydrographSeries';
import {
  createDefaultEditorConfig,
  sanitizeSoilLayer,
  type EditorBrushConfig,
} from './editor/editorTypes';

export interface GaugePeakRecord {
  readonly peakDischargeM3s: number;
  readonly peakDepthM: number;
}

export const DEFAULT_UI_SPEED_MULTIPLIER = 60;

export interface AchievedSpeedTracker {
  lastSimTimeSec: number | null;
  lastWallMs: number | null;
  smoothedRate: number | null;
}

export function createAchievedSpeedTracker(): AchievedSpeedTracker {
  return { lastSimTimeSec: null, lastWallMs: null, smoothedRate: null };
}

export function resetAchievedSpeedTracker(tracker: AchievedSpeedTracker): void {
  tracker.lastSimTimeSec = null;
  tracker.lastWallMs = null;
  tracker.smoothedRate = null;
}

/** Updates rolling EMA of actual achieved realtime factor (simSec / wallSec) over >= 350 ms windows. */
export function sampleAchievedSpeed(
  tracker: AchievedSpeedTracker,
  simTimeSec: number,
  wallMs: number,
  running: boolean,
): number | null {
  if (!running || !Number.isFinite(simTimeSec) || !Number.isFinite(wallMs)) {
    resetAchievedSpeedTracker(tracker);
    return null;
  }
  if (tracker.lastSimTimeSec === null || tracker.lastWallMs === null || simTimeSec < tracker.lastSimTimeSec) {
    tracker.lastSimTimeSec = simTimeSec;
    tracker.lastWallMs = wallMs;
    return tracker.smoothedRate;
  }
  const dtWallSec = (wallMs - tracker.lastWallMs) / 1000;
  if (dtWallSec < 0.35) return tracker.smoothedRate;
  const dtSimSec = simTimeSec - tracker.lastSimTimeSec;
  tracker.lastSimTimeSec = simTimeSec;
  tracker.lastWallMs = wallMs;
  if (dtSimSec <= 0) return tracker.smoothedRate;
  const instant = dtSimSec / dtWallSec;
  tracker.smoothedRate = tracker.smoothedRate === null ? instant : tracker.smoothedRate * 0.65 + instant * 0.35;
  return tracker.smoothedRate;
}

export interface ControllerNotice {
  readonly kind: 'info' | 'error';
  readonly code:
    | 'imported'
    | 'lidar_imported'
    | 'open_data_imported'
    | 'new_map_created'
    | 'exported'
    | 'import_error'
    | 'import_not_json'
    | 'import_schema'
    | 'lidar_unsupported'
    | 'lidar_empty'
    | 'lidar_parse_error'
    | 'open_data_invalid_bbox'
    | 'open_data_bbox_too_large'
    | 'open_data_network_error'
    | 'open_data_empty'
    | 'open_data_decode_error'
    | 'export_error'
    | 'worker_error'
    | 'editor_error'
    | 'building_overlap'
    | 'off_map_click'
    | 'hyetograph_error';
  readonly detail: string;
  readonly localizedName?: LocalizedText;
  readonly sizeKb?: string;
  readonly gridLabel?: string;
  readonly dxM?: string;
  readonly buildingId?: number;
}

export interface SimUiState {
  readonly activeScenario: ScenarioFileV1 | null;
  readonly activePresetId: PresetId | null;
  readonly loading: boolean;
  readonly running: boolean;
  readonly speedMultiplier: number;
  readonly achievedSpeedMultiplier: number | null;
  readonly speedLimited: boolean;
  readonly season: Season;
  readonly quality: QualityPresetId;
  readonly mapLayer: MapLayerMode;
  readonly curtainExaggeration: number;
  readonly telemetry: TelemetrySnapshot | null;
  readonly v2: V2TelemetrySnapshot | null;
  readonly baselineDamageEur: UncertaintyBandEur | null;
  readonly baselineRecord: DamageBaselineRecord | null;
  readonly roiReturnPeriodMode: RoiReturnPeriodMode;
  readonly budgetCapEur: number | null;
  readonly snowInitMm: number;
  readonly drainageMmPerHr: number;
  readonly gaugePeaks: Readonly<Record<string, GaugePeakRecord>>;
  readonly hydrograph: HydrographBufferState;
  readonly terrainRevision: number;
  readonly frameCount: number;
  readonly hoveredCell: readonly [number, number] | null;
  readonly inspectionRect: ColumnRect | null;
  readonly inspection: ColumnProfileSnapshot | null;
  readonly hasShallowBedrock: boolean;
  readonly editor: EditorBrushConfig;
  readonly hyetograph: StormHyetograph;
  readonly boundaryCount: number;
  readonly barrierCount: number;
  readonly hasManualEdits: boolean;
  readonly ramWarning: boolean;
  readonly webglError: string | null;
  readonly notice: ControllerNotice | null;
  /** Which SWE compute kernels the Worker runs (shown in the Details drawer). */
  readonly computeEngine: ComputeEngineInfo | null;
}

/** Narrow structural interface satisfied by SceneManager (and lightweight Node test doubles). */
export interface SceneControllerTarget extends RendererBridge {
  readonly instancedLayers?: {
    setSceneOverlay(overlay: InstancedOverlayConfig): void;
    setSeason(season: Season): void;
    setHighlightedDefence?(defenceId: string | null): void;
    setHighlightedBuilding?(buildingId: number | null): void;
  };
  releaseHeldFrame?(): ReturnType<RendererBridge['applyFrame']>;
  focusTerrain?(): void;
  focusWorldPoint?(worldX: number, worldZ: number, zoomDistanceM?: number): void;
  focusCell?(cellX: number, cellY: number, zoomDistanceM?: number): void;
  setHoveredCell?(cell: readonly [number, number] | null, brushRadiusCells?: number): void;
  setPrimaryOrbitEnabled?(enabled: boolean): void;
  setOnUserCameraMove?(cb: (() => void) | null): void;
  setSimulationRunning?(running: boolean): void;
  setMapLayerMode?(mode: MapLayerMode): void;
  setSelectionRect?(rect: ColumnRect | null): void;
  sampleSurface?(x: number, y: number): SurfaceProbeSample | null;
  hasShallowBedrock?(): boolean;
  getCurtainExaggeration?(): number;
  setCurtainExaggeration?(factor: number): void;
}

export type SimUiStateListener = (state: SimUiState) => void;

export function createInitialUiState(initialQuality: QualityPresetId): SimUiState {
  return {
    activeScenario: null, activePresetId: null, loading: false, running: false,
    speedMultiplier: DEFAULT_UI_SPEED_MULTIPLIER, achievedSpeedMultiplier: null, speedLimited: false,
    season: 'summer', quality: initialQuality, mapLayer: 'realistic', curtainExaggeration: DEFAULT_CURTAIN_EXAGGERATION,
    telemetry: null, v2: null, baselineDamageEur: null, baselineRecord: null,
    roiReturnPeriodMode: 100, budgetCapEur: null, snowInitMm: 0, drainageMmPerHr: 0, gaugePeaks: {},
    hydrograph: createHydrographBuffer(), terrainRevision: 0, frameCount: 0, hoveredCell: null,
    inspectionRect: null, inspection: null, hasShallowBedrock: false,
    editor: createDefaultEditorConfig(6), hyetograph: { segments: [] },
    boundaryCount: 0, barrierCount: 0, hasManualEdits: false, ramWarning: false,
    webglError: null, notice: null, computeEngine: null,
  };
}

export function patchEditorSoilLayer(
  layers: readonly SoilLayerTemplate[],
  layerIdx: number,
  patch: Partial<SoilLayerTemplate>,
): SoilLayerTemplate[] {
  if (layerIdx < 0 || layerIdx >= layers.length) return [...layers];
  return layers.map((layer, idx) =>
    idx === layerIdx ? sanitizeSoilLayer({ ...layer, ...patch }) : layer,
  );
}

export function mergeGaugePeaks(
  current: Readonly<Record<string, GaugePeakRecord>>,
  telemetry: TelemetrySnapshot,
): Record<string, GaugePeakRecord> {
  const next: Record<string, GaugePeakRecord> = { ...current };
  for (const g of telemetry.gauges) {
    const prev = next[g.id];
    next[g.id] = {
      peakDischargeM3s: Math.max(prev ? prev.peakDischargeM3s : 0, Math.abs(g.dischargeM3s)),
      peakDepthM: Math.max(prev ? prev.peakDepthM : 0, g.maxDepthM),
    };
  }
  return next;
}

export function buildTelemetryPatch(
  state: SimUiState,
  telemetry: TelemetrySnapshot,
  resetHistory = false,
  v2?: V2TelemetrySnapshot,
): Pick<SimUiState, 'telemetry' | 'gaugePeaks' | 'hydrograph' | 'v2'> {
  return {
    telemetry,
    v2: v2 ?? (resetHistory ? null : state.v2),
    gaugePeaks: mergeGaugePeaks(resetHistory ? {} : state.gaugePeaks, telemetry),
    hydrograph: recordHydrographTelemetry(
      resetHistory ? createHydrographBuffer(DEFAULT_HYDROGRAPH_MAX_SAMPLES, state.hyetograph) : state.hydrograph,
      telemetry,
    ),
  };
}

/** Builds a lightweight fingerprint of v2 3D visuals so InstancedLayers only rebuilds on actual changes. */
export function computeV2VisualSignature(v2: V2TelemetrySnapshot | null | undefined): string {
  if (!v2) return '';
  const bSig = v2.buildings.map((b) => `${b.id}:${b.structuralState}`).join(',');
  const dSig = v2.defences.map((d) => `${d.id}:${d.kind}:${d.deployed ? 1 : 0}:${d.faces.length}:${d.cells.length}`).join(',');
  return `${bSig}|${dSig}`;
}

export function buildDamageBaselineRecord(state: SimUiState, loadEpoch: number): DamageBaselineRecord | null {
  if (!state.v2 || !state.activeScenario) return null;
  return {
    scenarioId: state.activeScenario.id,
    loadEpoch,
    simTimeSec: state.telemetry?.simTimeSec ?? 0,
    damageEur: { ...state.v2.damage.totalDamageEur },
    defenceIds: state.v2.defences.map((d) => d.id),
    defenceNpvCostEur: state.v2.defenceLedger.totalNpvCostEur,
  };
}

export function computeBuildingCentroid(
  v2: V2TelemetrySnapshot | null,
  buildingId: number,
): readonly [number, number] | null {
  const b = v2?.buildings.find((item) => item.id === buildingId);
  if (!b || b.footprintCells.length === 0) return null;
  let sx = 0;
  let sy = 0;
  for (const [cx, cy] of b.footprintCells) {
    sx += cx;
    sy += cy;
  }
  return [sx / b.footprintCells.length, sy / b.footprintCells.length];
}
