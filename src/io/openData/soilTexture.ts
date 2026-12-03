import { SOIL_MATERIAL_IDS, type SoilLayerTemplate, type SoilMaterialId } from '../../core/state/soilProfiles';

/** One SoilGrids depth interval (fine-earth fractions in %, soil organic carbon in g/kg). */
export interface SoilGridsDepthSample {
  readonly topCm: number;
  readonly bottomCm: number;
  readonly sandPct: number;
  readonly siltPct: number;
  readonly clayPct: number;
  readonly socGPerKg: number | null;
}

export type UsdaTextureClass =
  | 'sand' | 'loamy_sand' | 'sandy_loam' | 'loam' | 'silt_loam' | 'silt'
  | 'sandy_clay_loam' | 'clay_loam' | 'silty_clay_loam' | 'sandy_clay' | 'silty_clay' | 'clay';

/** Organic-soil threshold: SOC above ~12 % (120 g/kg) is treated as peat (histosol). */
export const PEAT_SOC_THRESHOLD_G_PER_KG = 120;

/** SoilGrids v2 covers the top 2 m only; deeper model layers keep the regional column. */
export const SOILGRIDS_MAX_DEPTH_M = 2.0;

/** Classifies sand/silt/clay percentages with the USDA texture triangle (fractions renormalized to 100 %). */
export function classifyUsdaTexture(sandPct: number, siltPct: number, clayPct: number): UsdaTextureClass {
  const sum = sandPct + siltPct + clayPct;
  if (!(sum > 0)) throw new RangeError('Soil texture fractions must sum to a positive value.');
  const sand = (100 * sandPct) / sum;
  const silt = (100 * siltPct) / sum;
  const clay = (100 * clayPct) / sum;

  if (silt + 1.5 * clay < 15) return 'sand';
  if (silt + 2 * clay < 30) return 'loamy_sand';
  if ((clay >= 7 && clay < 20 && sand > 52) || (clay < 7 && silt < 50)) return 'sandy_loam';
  if (clay >= 7 && clay < 27 && silt >= 28 && silt < 50 && sand <= 52) return 'loam';
  if (silt >= 80 && clay < 12) return 'silt';
  if ((silt >= 50 && clay >= 12 && clay < 27) || (silt >= 50 && clay < 12)) return 'silt_loam';
  if (clay >= 20 && clay < 35 && silt < 28 && sand > 45) return 'sandy_clay_loam';
  if (clay >= 27 && clay < 40 && sand > 20 && sand <= 45) return 'clay_loam';
  if (clay >= 27 && clay < 40 && sand <= 20) return 'silty_clay_loam';
  if (clay >= 35 && sand > 45) return 'sandy_clay';
  if (clay >= 40 && silt >= 40) return 'silty_clay';
  if (clay >= 40) return 'clay';
  // Remaining slivers on class borders (e.g. clay 20–27 %, sand ≤ 45 %, silt < 28 %) behave like clay loam.
  return 'clay_loam';
}

/**
 * Maps a USDA class onto the 12-material hydraulic library (Rawls et al. 1983). Classes without
 * a dedicated material use the hydraulically closest neighbour (`Ks`, suction head).
 */
export function textureToSoilMaterial(cls: UsdaTextureClass): SoilMaterialId {
  switch (cls) {
    case 'sand': return SOIL_MATERIAL_IDS.SAND;
    case 'loamy_sand': return SOIL_MATERIAL_IDS.LOAMY_SAND;
    case 'sandy_loam': return SOIL_MATERIAL_IDS.SANDY_LOAM;
    case 'loam': return SOIL_MATERIAL_IDS.LOAM;
    case 'silt_loam':
    case 'silt': return SOIL_MATERIAL_IDS.SILT_LOAM;
    case 'sandy_clay_loam':
    case 'clay_loam':
    case 'silty_clay_loam': return SOIL_MATERIAL_IDS.CLAY_LOAM;
    case 'sandy_clay':
    case 'silty_clay':
    case 'clay': return SOIL_MATERIAL_IDS.CLAY;
  }
}

/** Material for one SoilGrids sample, switching to peat for strongly organic horizons. */
export function sampleToSoilMaterial(sample: SoilGridsDepthSample): SoilMaterialId {
  if (sample.socGPerKg !== null && sample.socGPerKg >= PEAT_SOC_THRESHOLD_G_PER_KG) return SOIL_MATERIAL_IDS.PEAT;
  return textureToSoilMaterial(classifyUsdaTexture(sample.sandPct, sample.siltPct, sample.clayPct));
}

/** Picks the sample whose interval contains `depthCm` (clamped to the sampled range). */
function sampleAtDepth(samples: readonly SoilGridsDepthSample[], depthCm: number): SoilGridsDepthSample {
  for (const s of samples) {
    if (depthCm >= s.topCm && depthCm < s.bottomCm) return s;
  }
  return depthCm < samples[0]!.topCm ? samples[0]! : samples[samples.length - 1]!;
}

/**
 * Overlays SoilGrids textures onto a regional base column: every layer starting within the top 2 m
 * takes the texture at its mid-depth; deeper layers (regolith, bedrock) and thicknesses stay regional.
 */
export function buildSoilColumnFromSamples(
  samples: readonly SoilGridsDepthSample[],
  baseColumn: readonly SoilLayerTemplate[],
): SoilLayerTemplate[] {
  if (samples.length === 0) throw new RangeError('At least one SoilGrids depth sample is required.');
  const sorted = [...samples].sort((a, b) => a.topCm - b.topCm);
  const out: SoilLayerTemplate[] = [];
  let topM = 0;
  for (const layer of baseColumn) {
    if (topM < SOILGRIDS_MAX_DEPTH_M) {
      const midCm = 100 * (topM + 0.5 * Math.min(layer.thicknessM, SOILGRIDS_MAX_DEPTH_M - topM));
      out.push({ ...layer, materialId: sampleToSoilMaterial(sampleAtDepth(sorted, midCm)) });
    } else {
      out.push({ ...layer });
    }
    topM += layer.thicknessM;
  }
  return out;
}
