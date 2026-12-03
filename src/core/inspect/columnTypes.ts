/** Active visual map layer mode shared across core types, worker protocol, renderer & UI. */
export type MapLayerMode = 'realistic' | 'waterways' | 'soilMoisture' | 'subsurface';

/** Active scalar field transferred in RenderFrameTransfer.overlayScalar. */
export type OverlayScalarKind = 'rootZoneSaturation' | 'groundwaterDepthM';

/** Inclusive grid-cell rectangle selected for column or area inspection. */
export interface ColumnRect {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

/** Summary statistics across one cell (min === mean === max) or a rectangular multi-cell selection. */
export interface StatBand {
  readonly mean: number;
  readonly min: number;
  readonly max: number;
}

export interface ColumnSurfaceSummary {
  readonly elevationM: StatBand;
  readonly waterDepthM: StatBand;
  readonly speedMs: StatBand;
  readonly velocityXMs: number;
  readonly velocityYMs: number;
  readonly wetFraction: number;
  readonly wetWaterDepthM: StatBand | null;
  readonly wetSpeedMs: StatBand | null;
  readonly snowSweM: StatBand;
  readonly dominantLanduse: number;
}

export interface ColumnLayerSummary {
  readonly index: number;
  readonly dominantMaterialId: number;
  readonly dominantFraction: number;
  readonly topDepthM: StatBand;
  readonly thicknessM: StatBand;
  readonly saturation: StatBand;
  readonly ksGeoMeanMs: number;
}

/**
 * Pure-core read-only snapshot of a 1-cell column or multi-cell rectangular area
 * across all 5..10 subsurface soil layers, surface flow, groundwater, and bedrock.
 */
export interface ColumnProfileSnapshot {
  readonly rect: ColumnRect;
  readonly cellCount: number;
  readonly areaM2: number;
  readonly surface: ColumnSurfaceSummary;
  readonly layers: readonly ColumnLayerSummary[];
  readonly rootZoneSaturation: StatBand;
  readonly groundwaterDepthM: StatBand | null;
  readonly perchedFraction: number;
  readonly bedrockDepthM: StatBand | null;
  readonly cumInfiltrationM: StatBand;
  readonly infiltrationRateMmPerHr: StatBand;
}

/** Reusable zero-allocation scratch buffers for computeColumnProfile(). */
export interface ColumnProfileScratch {
  readonly matCounts: Uint32Array;
  readonly luCounts: Uint32Array;
}

/** Sentinel value written to Float32Array depth fields when no groundwater/bedrock exists. */
export const NO_DEPTH_SENTINEL = -1;
