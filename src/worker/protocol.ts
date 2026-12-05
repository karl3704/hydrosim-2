import { type ComputeBackendPreference, type ComputeEngineInfo } from './computeBackendSelect';
import { type BoundarySpec } from '../core/engine/computeBackend';
import { type TelemetrySnapshot } from '../core/engine/multiRateScheduler';
import { type GaugeStationSpec } from '../core/hydro/gauges';
import { type StormHyetograph } from '../core/hydro/hyetograph';
import { type GridConfig } from '../core/state/arena';
import { type SoilLayerTemplate } from '../core/state/soilProfiles';
import { type Season, type VegTypeId } from '../core/state/vegetationSpecs';
import { type BuildingOccupancy } from '../core/v2/buildingRegistry';
import { type RoiReturnPeriodMode } from '../core/v2/damage';
import { type DefenceSpec } from '../core/v2/defences';
import { type ScenarioFileV1 } from '../io/scenarioTypes';
import {
  type DamageBaselineRecord,
  type RenderFrameTransfer,
  type SimPaceSnapshot,
  type V2TelemetryWire,
} from './protocolFrame';
import {
  type ColumnProfileSnapshot,
  type WorkerInspectCommand,
} from './protocolInspect';

export type {
  DamageBaselineRecord,
  RenderFrameTransfer,
  RoiComparisonStatus,
  SimPaceSnapshot,
  V2BuildingSnapshot,
  V2DefenceSnapshot,
  V2RoiTelemetrySnapshot,
  V2TelemetrySnapshot,
  V2TelemetryWire,
  V2BuildingUpdate,
  V2DamageSummary,
} from './protocolFrame';
export type {
  ColumnLayerSummary,
  ColumnProfileSnapshot,
  ColumnRect,
  ColumnSurfaceSummary,
  MapLayerMode,
  OverlayScalarKind,
  StatBand,
  WorkerInspectCommand,
} from './protocolInspect';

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

export type WorkerCommand =
  | { readonly type: 'LOAD_SCENARIO'; readonly scenario: ScenarioFileV1 }
  | { readonly type: 'SET_RUN_STATE'; readonly running: boolean; readonly speedMultiplier: number }
  | { readonly type: 'STEP_ONCE'; readonly dtMaxSec?: number }
  | { readonly type: 'RESET_SCENARIO' }
  /** Applies from the next LOAD_SCENARIO / RESET_SCENARIO on (results are bit-identical, speed differs). */
  | { readonly type: 'SET_COMPUTE_BACKEND'; readonly preference: ComputeBackendPreference }
  | { readonly type: 'SET_SEASON'; readonly season: Season }
  | { readonly type: 'APPLY_BRUSH'; readonly brush: EditorBrushCommand }
  /** `boundaries` (Session 25.3): estimated river inflows recomputed for the new rain, replacing all boundaries. */
  | { readonly type: 'SET_HYETOGRAPH'; readonly hyetograph: StormHyetograph; readonly boundaries?: readonly BoundarySpec[] }
  | { readonly type: 'SET_BUDGET_CAP'; readonly budgetCapEur: number | null }
  | { readonly type: 'SET_SNOW_INIT'; readonly snowInitMm: number }
  | { readonly type: 'SET_DRAINAGE'; readonly capacityMmPerHr: number }
  | {
      readonly type: 'SET_ROI_CONFIG';
      readonly baseline: DamageBaselineRecord | null;
      readonly returnPeriodMode: RoiReturnPeriodMode;
    }
  | WorkerInspectCommand
  | { readonly type: 'RETURN_FRAME_BUFFER'; readonly buffers: RenderFrameTransfer };

export type WorkerEvent =
  | {
      readonly type: 'SCENARIO_LOADED';
      readonly loadEpoch: number;
      readonly scenarioId: string;
      readonly grid: GridConfig;
      readonly terrainRevision: number;
      readonly telemetry: TelemetrySnapshot;
      readonly v2?: V2TelemetryWire;
      readonly computeEngine?: ComputeEngineInfo;
    }
  | {
      readonly type: 'FRAME';
      readonly loadEpoch: number;
      readonly frame: RenderFrameTransfer;
      readonly telemetry: TelemetrySnapshot;
      readonly v2?: V2TelemetryWire;
      readonly inspection?: ColumnProfileSnapshot | null;
      readonly pace?: SimPaceSnapshot;
    }
  | {
      readonly type: 'TELEMETRY';
      readonly loadEpoch: number;
      readonly telemetry: TelemetrySnapshot;
      readonly v2?: V2TelemetryWire;
      readonly inspection?: ColumnProfileSnapshot | null;
      readonly pace?: SimPaceSnapshot;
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
