import { type TelemetrySnapshot } from '../core/engine/multiRateScheduler';
import { type StormHyetograph } from '../core/hydro/hyetograph';
import { type SoilLayerTemplate } from '../core/state/soilProfiles';
import { type Season } from '../core/state/vegetationSpecs';
import { type LocalizedText, type ScenarioFileV1 } from '../io/scenarioTypes';
import { type PresetId } from '../presets/presetRegistry';
import { type InstancedOverlayConfig } from '../renderer/instancedLayers';
import { DEFAULT_CURTAIN_EXAGGERATION } from '../renderer/geologyCurtainGeometry';
import { type QualityPresetId, type RendererBridge } from '../renderer/rendererContracts';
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

export interface ControllerNotice {
  readonly kind: 'info' | 'error';
  readonly code:
    | 'imported'
    | 'exported'
    | 'import_error'
    | 'export_error'
    | 'worker_error'
    | 'editor_error'
    | 'hyetograph_error';
  readonly detail: string;
  readonly localizedName?: LocalizedText;
  readonly sizeKb?: string;
}

export interface SimUiState {
  readonly activeScenario: ScenarioFileV1 | null;
  readonly activePresetId: PresetId | null;
  readonly loading: boolean;
  readonly running: boolean;
  readonly speedMultiplier: number;
  readonly season: Season;
  readonly quality: QualityPresetId;
  readonly curtainExaggeration: number;
  readonly telemetry: TelemetrySnapshot | null;
  readonly gaugePeaks: Readonly<Record<string, GaugePeakRecord>>;
  readonly hydrograph: HydrographBufferState;
  readonly terrainRevision: number;
  readonly frameCount: number;
  readonly hoveredCell: readonly [number, number] | null;
  readonly editor: EditorBrushConfig;
  readonly hyetograph: StormHyetograph;
  readonly boundaryCount: number;
  readonly barrierCount: number;
  readonly hasManualEdits: boolean;
  readonly ramWarning: boolean;
  readonly webglError: string | null;
  readonly notice: ControllerNotice | null;
}

/** Narrow structural interface satisfied by SceneManager (and lightweight Node test doubles). */
export interface SceneControllerTarget extends RendererBridge {
  readonly instancedLayers?: {
    setSceneOverlay(overlay: InstancedOverlayConfig): void;
    setSeason(season: Season): void;
  };
  releaseHeldFrame?(): ReturnType<RendererBridge['applyFrame']>;
  focusTerrain?(): void;
  setHoveredCell?(cell: readonly [number, number] | null, brushRadiusCells?: number): void;
  setPrimaryOrbitEnabled?(enabled: boolean): void;
  getCurtainExaggeration?(): number;
  setCurtainExaggeration?(factor: number): void;
}

export type SimUiStateListener = (state: SimUiState) => void;

export function createInitialUiState(initialQuality: QualityPresetId): SimUiState {
  return {
    activeScenario: null,
    activePresetId: null,
    loading: false,
    running: false,
    speedMultiplier: 1,
    season: 'summer',
    quality: initialQuality,
    curtainExaggeration: DEFAULT_CURTAIN_EXAGGERATION,
    telemetry: null,
    gaugePeaks: {},
    hydrograph: createHydrographBuffer(),
    terrainRevision: 0,
    frameCount: 0,
    hoveredCell: null,
    editor: createDefaultEditorConfig(6),
    hyetograph: { segments: [] },
    boundaryCount: 0,
    barrierCount: 0,
    hasManualEdits: false,
    ramWarning: false,
    webglError: null,
    notice: null,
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
    const absQ = Math.abs(g.dischargeM3s);
    next[g.id] = {
      peakDischargeM3s: Math.max(prev ? prev.peakDischargeM3s : 0, absQ),
      peakDepthM: Math.max(prev ? prev.peakDepthM : 0, g.maxDepthM),
    };
  }
  return next;
}

export function buildTelemetryPatch(
  state: SimUiState,
  telemetry: TelemetrySnapshot,
  resetHistory = false,
): Pick<SimUiState, 'telemetry' | 'gaugePeaks' | 'hydrograph'> {
  return {
    telemetry,
    gaugePeaks: mergeGaugePeaks(resetHistory ? {} : state.gaugePeaks, telemetry),
    hydrograph: recordHydrographTelemetry(
      resetHistory ? createHydrographBuffer(DEFAULT_HYDROGRAPH_MAX_SAMPLES, state.hyetograph) : state.hydrograph,
      telemetry,
    ),
  };
}
