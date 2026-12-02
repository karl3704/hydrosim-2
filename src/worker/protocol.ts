import { type BoundarySpec } from '../core/engine/computeBackend';
import { type TelemetrySnapshot } from '../core/engine/multiRateScheduler';
import { type GaugeStationSpec } from '../core/hydro/gauges';
import { type StormHyetograph } from '../core/hydro/hyetograph';
import { type GridConfig } from '../core/state/arena';
import { type SoilLayerTemplate } from '../core/state/soilProfiles';
import { type Season, type VegTypeId } from '../core/state/vegetationSpecs';
import { type DefenceSpec } from '../core/v2/defences';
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
  readonly edgeCurtainRgba: Uint8Array;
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
  | { readonly type: 'RETURN_FRAME_BUFFER'; readonly buffers: RenderFrameTransfer };

export type WorkerEvent =
  | {
      readonly type: 'SCENARIO_LOADED';
      readonly loadEpoch: number;
      readonly scenarioId: string;
      readonly grid: GridConfig;
      readonly terrainRevision: number;
      readonly telemetry: TelemetrySnapshot;
    }
  | {
      readonly type: 'FRAME';
      readonly loadEpoch: number;
      readonly frame: RenderFrameTransfer;
      readonly telemetry: TelemetrySnapshot;
    }
  | {
      readonly type: 'TELEMETRY';
      readonly loadEpoch: number;
      readonly telemetry: TelemetrySnapshot;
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
