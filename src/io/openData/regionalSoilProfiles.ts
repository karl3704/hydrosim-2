import {
  DEFAULT_SOIL_PROFILES,
  SOIL_MATERIAL_IDS,
  type SoilLayerTemplate,
} from '../../core/state/soilProfiles';
import { MAX_SUBSURFACE_LAYERS, MIN_SUBSURFACE_LAYERS } from '../../core/state/arena';

/**
 * Editable regional soil columns used whenever SoilGrids is unavailable (503, CORS, rate limit, no data)
 * or when the user prefers a hand-picked regional profile. All columns are 6 layers deep and resized
 * to the scenario's `grid.nLayers` on import.
 */
export type RegionalSoilProfileId =
  | 'alluvialValley'
  | 'clayHillslope'
  | 'sandyLowland'
  | 'alpineThin'
  | 'peatMoor';

export const REGIONAL_SOIL_PROFILE_IDS: readonly RegionalSoilProfileId[] = Object.freeze([
  'alluvialValley', 'clayHillslope', 'sandyLowland', 'alpineThin', 'peatMoor',
]);

const M = SOIL_MATERIAL_IDS;

const REGIONAL_COLUMNS: Readonly<Record<RegionalSoilProfileId, readonly SoilLayerTemplate[]>> = Object.freeze({
  alluvialValley: DEFAULT_SOIL_PROFILES.alluvialValley!.layers,
  clayHillslope: DEFAULT_SOIL_PROFILES.clayHillslope!.layers,
  sandyLowland: [
    { materialId: M.LOAMY_SAND, thicknessM: 0.25 },
    { materialId: M.SAND, thicknessM: 0.5 },
    { materialId: M.SAND, thicknessM: 1.0 },
    { materialId: M.GRAVEL, thicknessM: 1.5 },
    { materialId: M.CLAY_LOAM, thicknessM: 2.0 },
    { materialId: M.BEDROCK, thicknessM: 3.0 },
  ],
  alpineThin: [
    { materialId: M.SANDY_LOAM, thicknessM: 0.2 },
    { materialId: M.GRAVEL, thicknessM: 0.4 },
    { materialId: M.FRACTURED_ROCK, thicknessM: 0.9 },
    { materialId: M.FRACTURED_ROCK, thicknessM: 1.5 },
    { materialId: M.BEDROCK, thicknessM: 2.0 },
    { materialId: M.BEDROCK, thicknessM: 3.0 },
  ],
  peatMoor: [
    { materialId: M.PEAT, thicknessM: 0.3 },
    { materialId: M.PEAT, thicknessM: 0.6 },
    { materialId: M.CLAY_LOAM, thicknessM: 0.8 },
    { materialId: M.CLAY, thicknessM: 1.2 },
    { materialId: M.FRACTURED_ROCK, thicknessM: 1.5 },
    { materialId: M.BEDROCK, thicknessM: 2.5 },
  ],
});

/** Default initial effective saturation shared with the offline LiDAR pipeline. */
export const IMPORT_SOIL_INITIAL_SATURATION = 0.55;

/** Returns a fresh copy of a regional soil column with the import default saturation. */
export function getRegionalSoilColumn(id: RegionalSoilProfileId): SoilLayerTemplate[] {
  const base = REGIONAL_COLUMNS[id] ?? REGIONAL_COLUMNS.alluvialValley;
  return base.map((layer) => ({ ...layer, initialSaturation: IMPORT_SOIL_INITIAL_SATURATION }));
}

/** Plain heuristic: high-relief / high-altitude terrain gets thin stony mountain soils, otherwise valley alluvium. */
export function suggestRegionalSoilProfile(summary: {
  readonly minElevationM: number;
  readonly maxElevationM: number;
}): RegionalSoilProfileId {
  const relief = summary.maxElevationM - summary.minElevationM;
  if (summary.maxElevationM > 1200 || relief > 600) return 'alpineThin';
  return 'alluvialValley';
}

/** Resizes a soil column to `nLayers` (repeating the deepest layer or truncating), clamped to 5–10 layers. */
export function fitSoilColumnToLayers(
  column: readonly SoilLayerTemplate[],
  nLayers: number,
): SoilLayerTemplate[] {
  if (column.length === 0) throw new RangeError('Soil column must contain at least one layer.');
  const n = Math.max(MIN_SUBSURFACE_LAYERS, Math.min(MAX_SUBSURFACE_LAYERS, Math.round(nLayers)));
  const out: SoilLayerTemplate[] = [];
  for (let i = 0; i < n; i++) out.push({ ...column[Math.min(i, column.length - 1)]! });
  return out;
}
