import { type BoundarySide, type BoundarySpec } from '../core/engine/computeBackend';
import { type GaugeStationSpec } from '../core/hydro/gauges';
import { type StormHyetograph } from '../core/hydro/hyetograph';
import {
  createGridConfig,
  DEFAULT_SUBSURFACE_LAYERS,
  estimateArenaByteLength,
  TILE_SIZE,
} from '../core/state/arena';
import { VEG_TYPES, type Season } from '../core/state/vegetationSpecs';
import {
  fitSoilColumnToLayers,
  getRegionalSoilColumn,
  type RegionalSoilProfileId,
} from '../io/openData/regionalSoilProfiles';
import { type DomainEdgeMode } from '../core/state/domainTypes';
import { type PolygonPoint } from '../io/polygonMask';
import { validateScenarioFileV1 } from '../io/scenarioCodec';
import { applyScenarioOutline } from '../io/scenarioOutline';
import { SCENARIO_SCHEMA_VERSION, type ScenarioFileV1 } from '../io/scenarioTypes';
import { SCENARIO_LIMITS } from '../io/scenarioValidators';
import { generateBlankElevation, type BlankTerrainKind } from './blankTerrain';
import { BUDGET_MAX_CELLS_PER_SIDE } from './deviceBudget';
import { packScenarioRasters } from './proceduralHelpers';

export { BLANK_TERRAIN_KINDS, type BlankTerrainKind } from './blankTerrain';

/** Selectable cell sizes [m]. 4 m with 1024 m x 1024 m gives the Raspberry Pi 5 default of 256 x 256 cells. */
export const BLANK_CELL_SIZES_M = [1, 2, 4, 8, 16, 32] as const;
export type BlankCellSizeM = (typeof BLANK_CELL_SIZES_M)[number];

export const BLANK_MIN_CELLS_PER_SIDE = 32;
/** Technical ceiling only — what fits THIS device is judged by `deviceBudget.ts` (Session 25.1). */
export const BLANK_MAX_CELLS_PER_SIDE = BUDGET_MAX_CELLS_PER_SIDE;

export const BLANK_LAND_COVERS = ['grass', 'cropland', 'shrub', 'deciduous_forest', 'coniferous_forest', 'bare'] as const;
export type BlankLandCover = (typeof BLANK_LAND_COVERS)[number];

const LAND_COVER_VEG: Readonly<Record<BlankLandCover, { readonly id: number; readonly ageYears: number }>> = {
  grass: { id: VEG_TYPES.GRASS, ageYears: 3 },
  cropland: { id: VEG_TYPES.CROPLAND, ageYears: 1 },
  shrub: { id: VEG_TYPES.SHRUB, ageYears: 6 },
  deciduous_forest: { id: VEG_TYPES.DECIDUOUS_FOREST, ageYears: 40 },
  coniferous_forest: { id: VEG_TYPES.CONIFEROUS_FOREST, ageYears: 40 },
  bare: { id: VEG_TYPES.BARE, ageYears: 0 },
};

/** Everything the wizard asks for. Sizes in metres are snapped to whole blocks of 16 cells. */
export interface BlankMapSpec {
  readonly name?: string;
  readonly widthM: number;
  readonly lengthM: number;
  readonly cellSizeM: BlankCellSizeM;
  readonly terrain: BlankTerrainKind;
  /** Pattern number for the `hills` terrain (any integer; same number = same hills). */
  readonly seed?: number;
  readonly soil?: RegionalSoilProfileId;
  readonly landCover?: BlankLandCover;
  readonly season?: Season;
  readonly nLayers?: number;
  /** Optional suffix that makes the scenario id unique (e.g. a timestamp supplied by the UI). */
  readonly idSuffix?: string;
  /** Optional drawn map shape in normalized coordinates ([0..1]², y = north→south); absent = whole rectangle. */
  readonly outline?: readonly PolygonPoint[];
  /** What happens at the drawn outline: closed wall or open edge where water can flow out (default open). */
  readonly outlineEdge?: DomainEdgeMode;
}

export type BlankMapSpeedTier = 'comfortable' | 'moderate' | 'heavy';

export interface BlankMapPlan {
  readonly nx: number;
  readonly ny: number;
  readonly dx: number;
  readonly widthM: number;
  readonly lengthM: number;
  readonly cellCount: number;
  /** Snap step: the side lengths are multiples of this many metres (16 cells). */
  readonly blockM: number;
  readonly arenaMegabytes: number;
  readonly tier: BlankMapSpeedTier;
}

const COMFORTABLE_MAX_CELLS = 256 * 256;
const MODERATE_MAX_CELLS = 512 * 512;

const DEFAULT_NAME = { en: 'My map', de: 'Meine Karte' } as const;

const TERRAIN_LABEL: Readonly<Record<BlankTerrainKind, { readonly en: string; readonly de: string }>> = {
  flat: { en: 'flat plain', de: 'ebene Fläche' },
  tilted: { en: 'tilted plane', de: 'geneigte Fläche' },
  v_valley: { en: 'V-shaped valley', de: 'V-Tal' },
  u_valley: { en: 'U-shaped valley', de: 'U-Tal' },
  hills: { en: 'gentle hills', de: 'sanfte Hügel' },
};

/** Moderate storm that fills a fresh map's channels without drowning it: 40 mm/h for 1 h, then 2 h of recession. */
const BLANK_STORM: StormHyetograph = Object.freeze({
  segments: [
    { durationSec: 3600, intensityMmPerHr: 40, tempC: 15 },
    { durationSec: 7200, intensityMmPerHr: 0, tempC: 15 },
  ],
});

/** Snaps a length [m] to the nearest multiple of 16 cells, clamped to 32..1024 cells. */
export function snapBlankMapSize(valueM: number, cellSizeM: number): number {
  const block = TILE_SIZE * cellSizeM;
  const blocks = Math.round((Number.isFinite(valueM) ? valueM : 0) / block);
  const minBlocks = BLANK_MIN_CELLS_PER_SIDE / TILE_SIZE;
  const maxBlocks = BLANK_MAX_CELLS_PER_SIDE / TILE_SIZE;
  return Math.max(minBlocks, Math.min(maxBlocks, blocks)) * block;
}

/** Validates the sizes, snaps them to whole 16-cell blocks and estimates memory & speed class. */
export function planBlankMap(
  widthM: number,
  lengthM: number,
  cellSizeM: number,
  nLayers = DEFAULT_SUBSURFACE_LAYERS,
): BlankMapPlan {
  if (!(BLANK_CELL_SIZES_M as readonly number[]).includes(cellSizeM)) {
    throw new RangeError(`Cell size must be one of ${BLANK_CELL_SIZES_M.join(', ')} m, got ${cellSizeM}.`);
  }
  if (!Number.isFinite(widthM) || !Number.isFinite(lengthM) || widthM <= 0 || lengthM <= 0) {
    throw new RangeError('Map width and length must be positive numbers.');
  }
  const snappedW = snapBlankMapSize(widthM, cellSizeM);
  const snappedL = snapBlankMapSize(lengthM, cellSizeM);
  const nx = snappedW / cellSizeM;
  const ny = snappedL / cellSizeM;
  const config = createGridConfig({ nx, ny, dx: cellSizeM, nLayers });
  const cellCount = nx * ny;
  const tier: BlankMapSpeedTier =
    cellCount <= COMFORTABLE_MAX_CELLS ? 'comfortable' : cellCount <= MODERATE_MAX_CELLS ? 'moderate' : 'heavy';
  return {
    nx, ny, dx: cellSizeM, widthM: snappedW, lengthM: snappedL, cellCount,
    blockM: TILE_SIZE * cellSizeM,
    arenaMegabytes: estimateArenaByteLength(config) / (1024 * 1024),
    tier,
  };
}

/** Every starting terrain falls towards the east, so the east edge drains freely and N/S/W are closed walls. */
const OUTLET_SIDE: BoundarySide = 'E';

function buildDefaultBoundaries(outlet: BoundarySide, nx: number, ny: number): BoundarySpec[] {
  return (['N', 'S', 'W', 'E'] as const).map((side) => ({
    side,
    rangeStart: 0,
    rangeEnd: (side === 'N' || side === 'S' ? nx : ny) - 1,
    type: side === outlet ? ('free_outfall' as const) : ('wall' as const),
  }));
}

/** One transect across the whole outlet edge, a few cells inland, so the hydrograph shows the total outflow. */
function buildOutletGauge(side: BoundarySide, nx: number, ny: number): GaugeStationSpec {
  const inset = Math.min(3, Math.max(1, Math.floor(Math.min(nx, ny) / 8)));
  const base = { id: 'blank-outlet', labelKey: 'gauge.lidarOutlet' } as const;
  if (side === 'E') return { ...base, cellsA: [nx - 1 - inset, 1], cellsB: [nx - 1 - inset, ny - 2] };
  if (side === 'W') return { ...base, cellsA: [inset, ny - 2], cellsB: [inset, 1] };
  if (side === 'S') return { ...base, cellsA: [nx - 2, ny - 1 - inset], cellsB: [1, ny - 1 - inset] };
  return { ...base, cellsA: [1, inset], cellsB: [nx - 2, inset] };
}

function buildScenarioId(name: string, plan: BlankMapPlan, spec: BlankMapSpec): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  const suffix = (spec.idSuffix ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 16);
  return ['custom', slug || 'map', spec.terrain.replace('_', '-'), `${plan.nx}x${plan.ny}`, suffix]
    .filter((p) => p.length > 0)
    .join('-');
}

function describe(plan: BlankMapPlan, terrain: BlankTerrainKind, lang: 'en' | 'de'): string {
  const unit = lang === 'de' ? 'm/Zelle' : 'm/cell';
  const lead = lang === 'de' ? 'Selbst angelegte Karte' : 'Map created from scratch';
  const text = `${lead}: ${TERRAIN_LABEL[terrain][lang]}, ${plan.widthM}×${plan.lengthM} m, ${plan.dx} ${unit} (${plan.nx}×${plan.ny}).`;
  return text.slice(0, SCENARIO_LIMITS.maxStringLen);
}

/** Builds a fully validated, playable `ScenarioFileV1` for the "New map" wizard. */
export function buildBlankScenario(spec: BlankMapSpec): ScenarioFileV1 {
  const nLayers = spec.nLayers ?? DEFAULT_SUBSURFACE_LAYERS;
  const plan = planBlankMap(spec.widthM, spec.lengthM, spec.cellSizeM, nLayers);
  const { nx, ny, dx } = plan;
  const cover = LAND_COVER_VEG[spec.landCover ?? 'grass'];
  const name = (spec.name ?? '').trim().slice(0, 80);
  const displayName = { en: name || DEFAULT_NAME.en, de: name || DEFAULT_NAME.de };

  const z = generateBlankElevation(spec.terrain, nx, ny, dx, spec.seed ?? 1);
  const outlet = OUTLET_SIDE;
  const landuse = new Uint8Array(nx * ny).fill(cover.id);
  const vegAge = new Float32Array(nx * ny).fill(cover.ageYears);

  const scenario: ScenarioFileV1 = {
    schemaVersion: SCENARIO_SCHEMA_VERSION,
    id: buildScenarioId(displayName.en, plan, spec),
    name: displayName,
    description: { en: describe(plan, spec.terrain, 'en'), de: describe(plan, spec.terrain, 'de') },
    grid: createGridConfig({ nx, ny, dx, nLayers }),
    season: spec.season ?? 'summer',
    soilTemplates: fitSoilColumnToLayers(getRegionalSoilColumn(spec.soil ?? 'alluvialValley'), nLayers),
    rasters: packScenarioRasters({ z, landuse, vegType: landuse, vegAge }),
    boundaries: buildDefaultBoundaries(outlet, nx, ny),
    gauges: [buildOutletGauge(outlet, nx, ny)],
    hyetograph: BLANK_STORM,
    waterTableInit: {
      enabled: true,
      depthBelowSurfaceM: 2.0,
      seedRiverDepthM: 0,
      smoothingLengthM: Math.min(200, Math.max(20, dx * 20)),
      spinUpSteps: 0,
    },
    provenance: { source: 'procedural', manualEditsApplied: false },
  };
  const shaped = spec.outline && spec.outline.length >= 3 ? applyScenarioOutline(scenario, spec.outline, spec.outlineEdge ?? 'outfall') : scenario;
  validateScenarioFileV1(shaped);
  return shaped;
}
