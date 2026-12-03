import {
  type ColumnLayerSummary,
  type ColumnProfileSnapshot,
  type ColumnRect,
  type ColumnSurfaceSummary,
  type MapLayerMode,
  type OverlayScalarKind,
  type StatBand,
} from '../core/inspect/columnTypes';

export type {
  ColumnLayerSummary,
  ColumnProfileSnapshot,
  ColumnRect,
  ColumnSurfaceSummary,
  MapLayerMode,
  OverlayScalarKind,
  StatBand,
};

/** Inspection & map-layer Worker commands kept separate to hold protocol.ts well under 250 lines. */
export type WorkerInspectCommand =
  | { readonly type: 'SET_MAP_LAYER'; readonly mode: MapLayerMode }
  | { readonly type: 'SET_INSPECTION'; readonly rect: ColumnRect | null };
