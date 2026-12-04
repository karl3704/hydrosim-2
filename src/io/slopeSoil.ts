import { SOIL_MATERIAL_IDS, type SoilLayerTemplate, type SoilMaterialId } from '../core/state/soilProfiles';
import { decodeFloat32Base64, decodeUint8Rle, encodeUint8Rle } from './rasterEncoding';
import { type ScenarioFileV1 } from './scenarioTypes';

/**
 * Slope-aware soil catena for imported terrain (Session 25).
 *
 * Input: an imported scenario whose `soilTemplates` hold the area's base column (SoilGrids, regional
 * profile or manual override). Output: the same scenario where
 *   - flat ground and valley floors (slope < ~15°) keep the base column unchanged,
 *   - hillslopes (~15°–30°) get a thinned copy of the base column (same materials, 60 % thickness),
 *   - steep slopes (> ~30°, the cells the importer already maps as bare rock/scree) get a thin stony
 *     profile: thin topsoil of the base material over gravel, fractured rock and shallow bedrock.
 * Cells are assigned via `soilProfileIndexRle` (0 = base column), so every profile stays editable.
 */

/** tan(15°) — below this the base column is kept (flat ground, valley floors). */
export const HILLSLOPE_TAN = 0.27;
/** tan(30°) — same threshold the importer uses for bare rock/scree land cover. */
export const STEEP_SLOPE_TAN = 0.58;

const M = SOIL_MATERIAL_IDS;
const ROCK: ReadonlySet<SoilMaterialId> = new Set([M.FRACTURED_ROCK, M.BEDROCK]);
const HILLSLOPE_THICKNESS_FACTOR = 0.6;
const MIN_LAYER_M = 0.05;

export interface SlopeSoilStats {
  readonly hillslopeCells: number;
  readonly steepCells: number;
}

/** Central-difference slope tangent |∇z| per cell (one-sided at the border), identical to the land-cover pass. */
export function computeSlopeTangent(elevation: Float32Array, nx: number, ny: number, dx: number): Float32Array {
  const out = new Float32Array(nx * ny);
  const inv2Dx = 1 / (2 * dx);
  for (let y = 0; y < ny; y++) {
    const ym = y > 0 ? y - 1 : 0;
    const yp = y < ny - 1 ? y + 1 : ny - 1;
    for (let x = 0; x < nx; x++) {
      const xm = x > 0 ? x - 1 : 0;
      const xp = x < nx - 1 ? x + 1 : nx - 1;
      const dzdx = (elevation[y * nx + xp]! - elevation[y * nx + xm]!) * inv2Dx;
      const dzdy = (elevation[yp * nx + x]! - elevation[ym * nx + x]!) * inv2Dx;
      out[y * nx + x] = Math.hypot(dzdx, dzdy);
    }
  }
  return out;
}

/** Same materials as the base column, soil layers thinned to 60 % (rock layers unchanged). */
export function buildHillslopeSoilColumn(base: readonly SoilLayerTemplate[]): SoilLayerTemplate[] {
  return base.map((layer) => (ROCK.has(layer.materialId) || layer.materialId === M.URBAN_SEALED
    ? { ...layer }
    : { ...layer, thicknessM: Math.max(MIN_LAYER_M, round2(layer.thicknessM * HILLSLOPE_THICKNESS_FACTOR)) }));
}

/** Thin stony mountain-slope column with the same layer count as `base`. */
export function buildSteepStonySoilColumn(base: readonly SoilLayerTemplate[]): SoilLayerTemplate[] {
  const top = base[0];
  const topMaterial = top && !ROCK.has(top.materialId) && top.materialId !== M.URBAN_SEALED ? top.materialId : M.SANDY_LOAM;
  const saturation = top?.initialSaturation;
  const sat = saturation !== undefined ? { initialSaturation: saturation } : {};
  const recipe: Array<{ materialId: SoilMaterialId; thicknessM: number }> = [
    { materialId: topMaterial, thicknessM: 0.12 },
    { materialId: M.GRAVEL, thicknessM: 0.25 },
    { materialId: M.FRACTURED_ROCK, thicknessM: 0.5 },
    { materialId: M.FRACTURED_ROCK, thicknessM: 1.0 },
  ];
  const out: SoilLayerTemplate[] = [];
  for (let i = 0; i < base.length; i++) {
    const r = recipe[i] ?? { materialId: M.BEDROCK, thicknessM: Math.min(3, 1.5 + 0.5 * (i - recipe.length)) };
    out.push({ ...r, ...sat });
  }
  return out;
}

const round2 = (v: number): number => Math.round(v * 100) / 100;

/** Applies the slope catena; returns the scenario unchanged when no cell is steeper than ~15°. */
export function applySlopeAwareSoil(scenario: ScenarioFileV1): { scenario: ScenarioFileV1; stats: SlopeSoilStats } {
  const { nx, ny, dx } = scenario.grid;
  const cellCount = nx * ny;
  const elevation = decodeFloat32Base64(scenario.rasters.elevationB64, cellCount, 'rasters.elevationB64');
  const slope = computeSlopeTangent(elevation, nx, ny, dx);
  const existingProfiles = scenario.soilProfiles ?? [];
  const index = scenario.rasters.soilProfileIndexRle
    ? decodeUint8Rle(scenario.rasters.soilProfileIndexRle, cellCount, 'rasters.soilProfileIndexRle', existingProfiles.length)
    : new Uint8Array(cellCount);

  let hillslopeCells = 0;
  let steepCells = 0;
  for (let i = 0; i < cellCount; i++) {
    if (index[i] !== 0) continue; // keep any profile assigned earlier
    if (slope[i]! > STEEP_SLOPE_TAN) steepCells++;
    else if (slope[i]! > HILLSLOPE_TAN) hillslopeCells++;
  }
  if (hillslopeCells + steepCells === 0) return { scenario, stats: { hillslopeCells, steepCells } };
  if (existingProfiles.length + 2 > 255) return { scenario, stats: { hillslopeCells: 0, steepCells: 0 } };

  const profiles = [...existingProfiles];
  let hillIdx = 0;
  let steepIdx = 0;
  if (hillslopeCells > 0) { profiles.push(buildHillslopeSoilColumn(scenario.soilTemplates)); hillIdx = profiles.length; }
  if (steepCells > 0) { profiles.push(buildSteepStonySoilColumn(scenario.soilTemplates)); steepIdx = profiles.length; }
  for (let i = 0; i < cellCount; i++) {
    if (index[i] !== 0) continue;
    if (slope[i]! > STEEP_SLOPE_TAN) index[i] = steepIdx;
    else if (slope[i]! > HILLSLOPE_TAN) index[i] = hillIdx;
  }
  return {
    scenario: {
      ...scenario,
      soilProfiles: profiles,
      rasters: { ...scenario.rasters, soilProfileIndexRle: encodeUint8Rle(index) },
    },
    stats: { hillslopeCells, steepCells },
  };
}
