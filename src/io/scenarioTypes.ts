import { type BoundarySpec } from '../core/engine/computeBackend';
import { type GaugeStationSpec } from '../core/hydro/gauges';
import { type StormHyetograph } from '../core/hydro/hyetograph';
import { type GridConfig } from '../core/state/arena';
import { type DomainEdgeMode } from '../core/state/domainTypes';
import { type SoilLayerTemplate } from '../core/state/soilProfiles';
import { type Season } from '../core/state/vegetationSpecs';
import { type WaterTableInitSpec } from '../core/subsurface/waterTableInit';

export const SCENARIO_SCHEMA_VERSION = 1 as const;

export interface LocalizedText {
  readonly en: string;
  readonly de: string;
}

export interface ScenarioWaterTableInit extends WaterTableInitSpec {
  /** Optional cap [m] to seed initial channel depth where smooth water table exceeds bed. */
  readonly seedRiverDepthM?: number;
  /** Optional screened-Poisson smoothing length L [m]. */
  readonly smoothingLengthM?: number;
  /** Optional pre-sim coupled lateral+percolation spin-up steps. */
  readonly spinUpSteps?: number;
}

export interface ScenarioBarrierEntry {
  /** Face X index in [0, nx] (for barriersX) or cell X index in [0, nx-1] (for barriersY). */
  readonly x: number;
  /** Cell Y index in [0, ny-1] (for barriersX) or face Y index in [0, ny] (for barriersY). */
  readonly y: number;
  /** Barrier crest elevation [m]. */
  readonly crestM: number;
}

export interface ScenarioRastersV1 {
  /** Base64 little-endian IEEE-754 Float32Array[nx * ny] bed elevation z [m]. */
  readonly elevationB64: string;
  /** Optional RLE [val, count, ...] Uint8Array[nx * ny] landuse class IDs. */
  readonly landuseRle?: readonly number[];
  /** Optional RLE [val, count, ...] Uint8Array[nx * ny] VegTypeId overrides (defaults to landuse). */
  readonly vegTypeRle?: readonly number[];
  /** Optional RLE [val, count, ...] Float32Array[nx * ny] vegetation age [years]. */
  readonly vegAgeRle?: readonly number[];
  /**
   * Optional RLE [val, count, ...] Uint8Array[nx * ny] per-cell soil profile index:
   * 0 = default `soilTemplates`, k >= 1 = `soilProfiles[k - 1]`.
   */
  readonly soilProfileIndexRle?: readonly number[];
  /** Optional Base64 little-endian Float32Array[nx * ny] initial surface water depth h [m]. */
  readonly initialDepthB64?: string;
  /** Optional sparse thin sub-grid barriers along X-faces [(nx + 1) * ny]. */
  readonly barriersX?: readonly ScenarioBarrierEntry[];
  /** Optional sparse thin sub-grid barriers along Y-faces [nx * (ny + 1)]. */
  readonly barriersY?: readonly ScenarioBarrierEntry[];
}

export interface BuildingRecordV1 {
  readonly id: number;
  readonly footprintCells: readonly (readonly [number, number])[];
  readonly floorElevationM: number;
  readonly stories: number;
  readonly occupancy: 'residential' | 'commercial' | 'industrial' | 'infrastructure';
  /**
   * Session 28.2 (optional, visual only): simplified real footprint outline as an open ring of
   * `[x, y]` grid metres (x = column · dx from the west edge, y = row · dx from the north edge).
   * Physics always uses `footprintCells`; absent = the renderer draws the cell footprint.
   */
  readonly outlineM?: readonly (readonly [number, number])[];
  /** Session 28.2 (optional, visual only): real building height [m] above the ground (e.g. OSM). */
  readonly heightM?: number;
}

export interface DefenceFaceRecordV1 {
  readonly axis: 'x' | 'y';
  readonly x: number;
  readonly y: number;
  readonly crestM?: number;
}

export interface DefenceRecordV1 {
  readonly id: string;
  readonly kind: 'floodwall' | 'levee' | 'mobile_barrier' | 'retention_basin' | 'afforestation' | 'pump';
  readonly crestM?: number;
  readonly heightAboveBedM?: number;
  readonly deployed?: boolean;
  readonly deploymentCount?: number;
  readonly cells?: readonly (readonly [number, number])[];
  /** Per-face axis and crest elevation for lossless barrier roundtrip. */
  readonly faces?: readonly DefenceFaceRecordV1[];
  /** Optional perimeter weir faces for retention basins. */
  readonly weirFaces?: readonly DefenceFaceRecordV1[];
  /** Excavation depth [m] for retention_basin measures. */
  readonly excavationDepthM?: number;
  /** Target VegTypeId (0..7) for afforestation measures. */
  readonly vegType?: number;
  /** Target vegetation stand age [years] for afforestation measures. */
  readonly vegAgeYears?: number;
  /** Optional CapEx override [EUR]. */
  readonly capexOverrideEur?: number;
  /** Optional annual OpEx override [EUR/yr]. */
  readonly annualOpexOverrideEur?: number;
}

export interface ScenarioV2Data {
  readonly buildings: readonly BuildingRecordV1[];
  readonly defences: readonly DefenceRecordV1[];
  readonly snowInitMm?: number;
  /** Reference elevation [m] at which hyetograph air temperature is defined (defaults to 0 m). */
  readonly snowRefElevationM?: number;
  /** Session 28.1: urban sewer over sealed town cells and roofs; absent or 0 mm/h = no sewer. */
  readonly drainage?: { readonly capacityMmPerHr: number };
}

/** Where an imported layer came from (v3 Open-Data honesty; brushes may later override any layer). */
export type ImportedLayerSource =
  | 'terrarium' | 'copernicus-glo30' | 'local-lidar'
  | 'osm' | 'slope-default'
  | 'soilgrids' | 'regional' | 'manual'
  | 'open-meteo' | 'default-storm';

export interface ScenarioLayerSourcesV1 {
  readonly elevation?: ImportedLayerSource;
  readonly landuse?: ImportedLayerSource;
  readonly soil?: ImportedLayerSource;
  readonly rainfall?: ImportedLayerSource;
}

export interface ScenarioProvenance {
  readonly source: 'procedural' | 'open-data' | 'local-lidar';
  readonly crs?: string;
  readonly manualEditsApplied: boolean;
  /** Optional per-layer import sources (set by the v3 Open-Data import). */
  readonly layerSources?: ScenarioLayerSourcesV1;
}

/**
 * Optional map shape (Session 25.1): which cells of the rectangle belong to the map.
 * Absent = the whole rectangle. `edge: 'wall'` closes the outline, `'outfall'` lets surface water leave across it.
 */
export interface ScenarioDomainV1 {
  /** RLE [val, count, ...] Uint8Array[nx * ny]: 1 = inside the map, 0 = outside. */
  readonly maskRle: readonly number[];
  readonly edge: DomainEdgeMode;
  /**
   * Optional (Session 25.2, real catchments; `edge: 'wall'` only): outside cells touching the map that stay open as a
   * free outfall — the catchment outlet. Cell indices `y * nx + x`, at most `MAX_DOMAIN_OUTLET_CELLS`.
   */
  readonly outletCells?: readonly number[];
}

/** Versioned ScenarioFileV1 used uniformly for presets, Save/Load JSON, and v3 Open-Data imports. */
export interface ScenarioFileV1 {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly name: LocalizedText;
  readonly description: LocalizedText;
  readonly grid: GridConfig;
  readonly season: Season;
  /** Default soil column applied to every cell (length === grid.nLayers). */
  readonly soilTemplates: readonly SoilLayerTemplate[];
  /** Optional alternate soil column profiles referenced by 1-based index in `soilProfileIndexRle`. */
  readonly soilProfiles?: readonly (readonly SoilLayerTemplate[])[];
  readonly rasters: ScenarioRastersV1;
  readonly boundaries: readonly BoundarySpec[];
  readonly gauges: readonly GaugeStationSpec[];
  readonly hyetograph: StormHyetograph;
  readonly waterTableInit: ScenarioWaterTableInit;
  readonly v2Data?: ScenarioV2Data;
  readonly provenance?: ScenarioProvenance;
  /** Optional free map shape (Session 25.1). */
  readonly domain?: ScenarioDomainV1;
}
