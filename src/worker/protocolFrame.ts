import { type OverlayScalarKind } from '../core/inspect/columnTypes';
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
  type UncertaintyBandEur,
} from '../core/v2/defences';

/**
 * Honest Worker-side pacing report (Session 24.2): the real-time factor the Worker actually reached
 * over the last ~1 s window, and whether the device's compute (not the chosen speed) is the limit.
 */
export interface SimPaceSnapshot {
  readonly targetSpeed: number;
  /** Achieved simulated seconds per wall-clock second (smoothed); null until the first window closes. */
  readonly achievedSpeed: number | null;
  /** Share of wall-clock time the Worker spent computing physics + frames [0..1]. */
  readonly busyFraction: number;
  /** True when the Worker is saturated and still falls clearly short of `targetSpeed`. */
  readonly computeLimited: boolean;
}

/** Damage totals for the UI; the per-building estimates stay in the Worker (thousands of OSM buildings). */
export type V2DamageSummary = Omit<FloodDamageAssessment, 'buildings'>;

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
  /** Session 28.2: real outline [grid metres] + height [m] for 3D only; sent with the full list, never in updates. */
  readonly outlineM?: readonly (readonly [number, number])[];
  readonly heightM?: number;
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
  readonly damage: V2DamageSummary;
  readonly roiComparison: V2RoiTelemetrySnapshot | null;
  readonly totalSnowSweM3: number;
  readonly snowCoveredAreaM2: number;
  readonly meanSnowSweMm: number;
  readonly maxSnowSweMm: number;
}

/** Live building fields that change during a run (static footprint/storeys/use are sent once). */
export type V2BuildingUpdate = Pick<
  V2BuildingSnapshot, 'id' | 'structuralState' | 'cellarVolumeM3' | 'cellarCapacityM3' | 'maxFloodLoad'
>;

/**
 * Wire form of the v2 snapshot (Session 28): with thousands of imported buildings, cloning every footprint
 * each frame cost ~16 ms. The Worker sends the `full` list after a load or any add/remove, otherwise only
 * the buildings whose live state changed; the Main Thread merges them back into a `V2TelemetrySnapshot`.
 */
export interface V2TelemetryWire extends Omit<V2TelemetrySnapshot, 'buildings'> {
  readonly buildings: {
    readonly full?: readonly V2BuildingSnapshot[];
    readonly updates?: readonly V2BuildingUpdate[];
  };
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
  /** Included ONLY when terrainRevision increments (layer-0 SoilMaterialId per cell, 64 KB at 256²). */
  readonly topSoilMaterial?: Uint8Array;
  /** Included ONLY when terrainRevision increments (R8 permanent river/thalweg mask, 0 or 255, 64 KB at 256²). */
  readonly channelMask?: Uint8Array;
  /** Included ONLY when terrainRevision increments (cumulative layer bottom depths [m], cols * nLayers). */
  readonly edgeLayerDepthM?: Float32Array;
  /** Pooled reusable scalar overlay transferred ONLY when mapLayer is soilMoisture or subsurface. */
  readonly overlayScalar?: Float32Array;
  /** Identifies the semantics of overlayScalar ('rootZoneSaturation' | 'groundwaterDepthM'). */
  readonly overlayKind?: OverlayScalarKind;
  /** One-shot depth to BEDROCK [m] (-1 if absent), transferred ONLY when subsurface layer is active on revision change. */
  readonly bedrockDepthM?: Float32Array;
}
