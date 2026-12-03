import { type BoundarySpec } from '../core/engine/computeBackend';
import { type TelemetrySnapshot } from '../core/engine/multiRateScheduler';
import { type GaugeStationSpec } from '../core/hydro/gauges';
import { type StormHyetograph } from '../core/hydro/hyetograph';
import { type GridConfig } from '../core/state/arena';
import { type SoilLayerTemplate } from '../core/state/soilProfiles';
import { type Season, type VegTypeId } from '../core/state/vegetationSpecs';
import { type BuildingOccupancy, type BuildingStructuralState } from '../core/v2/buildingRegistry';
import {
  type DefenceDamageRoiSummary,
  type FloodDamageAssessment,
  type RoiReturnPeriodMode,
} from '../core/v2/damage';
import {
  type DefenceBudgetLedger,
  type DefenceFaceInput,
  type DefenceKind,
  type DefenceSpec,
  type UncertaintyBandEur,
} from '../core/v2/defences';
import { type ScenarioFileV1 } from '../io/scenarioTypes';

export type EditorBrushCommand =
  | {
      readonly kind: 'raise_lower';
      readonly centerX: number;
      readonly centerY: number;
      readonly radiusCells: number;
      readonly deltaM: number;
    }
  | {
      readonly kind: 'smooth';
      readonly centerX: number;
      readonly centerY: number;
      readonly radiusCells: number;
      readonly strength: number;
    }
  | {
      readonly kind: 'carve_river';
      readonly centerX: number;
      readonly centerY: number;
      readonly radiusCells: number;
      readonly depthM: number;
    }
  | {
      readonly kind: 'paint_soil';
      readonly centerX: number;
      readonly centerY: number;
      readonly radiusCells: number;
      readonly layers: readonly SoilLayerTemplate[];
    }
  | {
      readonly kind: 'paint_landuse';
      readonly centerX: number;
      readonly centerY: number;
      readonly radiusCells: number;
      readonly landuseId: number;
      readonly vegType: VegTypeId;
      readonly vegAgeYears: number;
    }
  | {
      readonly kind: 'place_source';
      readonly boundary: BoundarySpec;
    }
  | {
      readonly kind: 'place_gauge';
      readonly gauge: GaugeStationSpec;
    }
  | {
      readonly kind: 'draw_barrier';
      readonly axis: 'x' | 'y';
      readonly x: number;
      readonly y: number;
      readonly crestM: number;
    }
  | {
      readonly kind: 'place_building';
      readonly buildingId: number;
      readonly cells: readonly (readonly [number, number])[];
      readonly occupancy?: BuildingOccupancy;
      readonly stories?: number;
      readonly floorElevationM?: number;
    }
  | {
      readonly kind: 'remove_building';
      readonly buildingId: number;
    }
  | {
      readonly kind: 'apply_defence';
      readonly defence: DefenceSpec;
    }
  | {
      readonly kind: 'remove_defence';
      readonly defenceId: string;
    }
  | {
      readonly kind: 'toggle_mobile_barrier';
      readonly defenceId: string;
      readonly deployed: boolean;
    };

/** Live v2 building status mirrored from Worker -> Main Thread for 3D rendering & damage UI. */
export interface V2BuildingSnapshot {
  readonly id: number;
  readonly occupancy: BuildingOccupancy;
  readonly stories: number;
  readonly floorElevationM: number;
  readonly footprintCells: readonly (readonly [number, number])[];
  readonly structuralState: BuildingStructuralState;
  readonly cellarVolumeM3: number;
  readonly cellarCapacityM3: number;
  readonly maxFloodLoad: number;
}

/** Live v2 defence summary mirrored from Worker -> Main Thread for 3D visuals & budget UI. */
export interface V2DefenceSnapshot {
  readonly id: string;
  readonly kind: DefenceKind;
  readonly deployed: boolean;
  readonly deploymentCount: number;
  readonly lengthM: number;
  readonly areaM2: number;
  readonly storageVolumeM3: number;
  readonly excavationDepthM: number;
  readonly capexEur: number;
  readonly annualOpexEur: number;
  readonly npvTotalCostEur: number;
  readonly faces: readonly DefenceFaceInput[];
  readonly cells: readonly (readonly [number, number])[];
}

/** Captured baseline run metadata for time- and scenario-matched ROI comparison (P1-3). */
export interface DamageBaselineRecord {
  readonly scenarioId: string;
  readonly loadEpoch: number;
  readonly simTimeSec: number;
  readonly damageEur: UncertaintyBandEur;
  readonly defenceIds: readonly string[];
  readonly defenceNpvCostEur: number;
}

export type RoiComparisonStatus = 'ready' | 'pending_time' | 'no_incremental_cost';

/** Worker-computed ROI comparison snapshot so UI panels need zero core runtime imports (P1-3, P2-12). */
export interface V2RoiTelemetrySnapshot {
  readonly status: RoiComparisonStatus;
  readonly targetSimTimeSec: number;
  readonly currentSimTimeSec: number;
  readonly returnPeriodMode: RoiReturnPeriodMode;
  readonly incrementalCostEur: number;
  readonly summary: DefenceDamageRoiSummary | null;
}

/** Live v2 buildings, defences, honest EU-JRC damage bands & snowpack telemetry snapshot. */
export interface V2TelemetrySnapshot {
  readonly buildings: readonly V2BuildingSnapshot[];
  readonly defences: readonly V2DefenceSnapshot[];
  readonly defenceLedger: DefenceBudgetLedger;
  readonly damage: FloodDamageAssessment;
  readonly roiComparison: V2RoiTelemetrySnapshot | null;
  readonly totalSnowSweM3: number;
  readonly snowCoveredAreaM2: number;
  readonly meanSnowSweMm: number;
  readonly maxSnowSweMm: number;
}

/** Compact render-only transfer payload bouncing between Worker and Main Thread via Transferable ping-pong. */
export interface RenderFrameTransfer {
  readonly loadEpoch: number;
  readonly simTimeSec: number;
  readonly terrainRevision: number;
  readonly nx: number;
  readonly ny: number;
  readonly dx: number;
  readonly edgeCurtainCols: number;
  readonly edgeCurtainRows: number;
  readonly waterDepth: Float32Array;
  readonly velX: Float32Array;
  readonly velY: Float32Array;
  readonly surfaceMoisture: Float32Array;
  readonly snowSwe: Float32Array;
  readonly hasSnow?: boolean;
  readonly edgeCurtainRgba: Uint8Array;
  readonly rainMmPerHr?: number;
  readonly airTempC?: number;
  readonly snowRefElevationM?: number;
  /** Included ONLY when terrainRevision increments (scenario load or editor edit). */
  readonly elevation?: Float32Array;
  /** Included ONLY when terrainRevision increments (scenario load or editor edit). */
  readonly landuse?: Uint8Array;
  /** Included ONLY when terrainRevision increments (cumulative layer bottom depths [m], cols * nLayers). */
  readonly edgeLayerDepthM?: Float32Array;
}

export type WorkerCommand =
  | { readonly type: 'LOAD_SCENARIO'; readonly scenario: ScenarioFileV1 }
  | { readonly type: 'SET_RUN_STATE'; readonly running: boolean; readonly speedMultiplier: number }
  | { readonly type: 'STEP_ONCE'; readonly dtMaxSec?: number }
  | { readonly type: 'RESET_SCENARIO' }
  | { readonly type: 'SET_SEASON'; readonly season: Season }
  | { readonly type: 'APPLY_BRUSH'; readonly brush: EditorBrushCommand }
  | { readonly type: 'SET_HYETOGRAPH'; readonly hyetograph: StormHyetograph }
  | { readonly type: 'SET_BUDGET_CAP'; readonly budgetCapEur: number | null }
  | { readonly type: 'SET_SNOW_INIT'; readonly snowInitMm: number }
  | {
      readonly type: 'SET_ROI_CONFIG';
      readonly baseline: DamageBaselineRecord | null;
      readonly returnPeriodMode: RoiReturnPeriodMode;
    }
  | { readonly type: 'RETURN_FRAME_BUFFER'; readonly buffers: RenderFrameTransfer };

export type WorkerEvent =
  | {
      readonly type: 'SCENARIO_LOADED';
      readonly loadEpoch: number;
      readonly scenarioId: string;
      readonly grid: GridConfig;
      readonly terrainRevision: number;
      readonly telemetry: TelemetrySnapshot;
      readonly v2?: V2TelemetrySnapshot;
    }
  | {
      readonly type: 'FRAME';
      readonly loadEpoch: number;
      readonly frame: RenderFrameTransfer;
      readonly telemetry: TelemetrySnapshot;
      readonly v2?: V2TelemetrySnapshot;
    }
  | {
      readonly type: 'TELEMETRY';
      readonly loadEpoch: number;
      readonly telemetry: TelemetrySnapshot;
      readonly v2?: V2TelemetrySnapshot;
    }
  | {
      readonly type: 'RUN_STATE';
      readonly loadEpoch: number;
      readonly running: boolean;
      readonly speedMultiplier: number;
    }
  | {
      readonly type: 'ERROR';
      readonly loadEpoch: number;
      readonly message: string;
      readonly commandType?: WorkerCommand['type'];
    };
