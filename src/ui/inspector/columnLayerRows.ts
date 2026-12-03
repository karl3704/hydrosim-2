import { type ColumnLayerSummary } from '../../core/inspect/columnTypes';
import { SOIL_MATERIAL_IDS, SOIL_MATERIALS } from '../../core/state/soilProfiles';
import { type Locale, type Translator, translateDynamic } from '../../i18n/i18n';
import { formatFixedLocale } from '../formatters';
import { materialHexString, soilPatternKind, type SoilPatternKind } from './soilColors';

export interface InspectorLayerRow {
  readonly index: number;
  readonly materialId: number;
  readonly materialName: string;
  readonly patternKind: SoilPatternKind;
  readonly hexColor: string;
  readonly isFracturedRock: boolean;
  readonly isBedrock: boolean;
  readonly isSealed: boolean;
  readonly topDepthM: number;
  readonly thicknessM: number;
  readonly topDepthLabel: string;
  /** Real layer thickness, e.g. `0.45 m` (the drawing's depth axis is compressed). */
  readonly thicknessLabel: string;
  readonly satMean: number;
  readonly satMin: number;
  readonly satMax: number;
  readonly satPctLabel: string;
  /** Plain-language pore water line, e.g. `64% filled with water`. */
  readonly waterLabel: string;
  /** One-sentence plain-language explanation of the material (hover caption). */
  readonly explanation: string;
  readonly ksLabel: string;
}

function formatKsMmPerHr(ksMs: number, locale: Locale): string {
  if (!Number.isFinite(ksMs) || ksMs <= 0) return '0 mm/h';
  const mmHr = ksMs * 3_600_000;
  if (mmHr >= 100) return `${Math.round(mmHr)} mm/h`;
  if (mmHr >= 1) return `${formatFixedLocale(mmHr, 1, locale)} mm/h`;
  return `${formatFixedLocale(mmHr, 2, locale)} mm/h`;
}

/** Layer thickness with 2 decimals below 1 m (0.25 m) and 1 decimal above (1.5 m). */
export function formatThicknessM(thicknessM: number, locale: Locale): string {
  const v = Math.max(0, thicknessM);
  return `${formatFixedLocale(v, v < 1 ? 2 : 1, locale)} m`;
}

function pct(v: number): number {
  return Math.round(Math.max(0, Math.min(1, v)) * 100);
}

function waterLabelFor(
  layer: ColumnLayerSummary,
  isBedrock: boolean,
  isSealed: boolean,
  isArea: boolean,
  t: Translator,
): string {
  if (isSealed) return t('inspect.layer.sealed');
  if (isBedrock) return t('inspect.layer.rockSolid');
  const mean = pct(layer.saturation.mean);
  const min = pct(layer.saturation.min);
  const max = pct(layer.saturation.max);
  if (isArea && max - min >= 3) return t('inspect.layer.waterRange', { pct: mean, min, max });
  return t('inspect.layer.water', { pct: mean });
}

/** Builds localized, plain-language rows for every soil layer of the snapshot (surface → bedrock). */
export function buildLayerRows(
  layers: readonly ColumnLayerSummary[],
  isArea: boolean,
  locale: Locale,
  t: Translator,
): InspectorLayerRow[] {
  return layers.map((layer) => {
    const mat = SOIL_MATERIALS[layer.dominantMaterialId];
    const baseName = mat ? translateDynamic(locale, mat.nameKey) : `#${layer.dominantMaterialId}`;
    const materialName =
      isArea && layer.dominantFraction < 0.995
        ? t('inspect.layer.mixed', { name: baseName, pct: Math.round(layer.dominantFraction * 100) })
        : baseName;
    const isBedrock = layer.dominantMaterialId === SOIL_MATERIAL_IDS.BEDROCK;
    const isSealed = layer.dominantMaterialId === SOIL_MATERIAL_IDS.URBAN_SEALED;
    const isFracturedRock = layer.dominantMaterialId === SOIL_MATERIAL_IDS.FRACTURED_ROCK;
    const explanation = mat ? translateDynamic(locale, `inspect.mat.${mat.code}`, '') : '';
    return {
      index: layer.index,
      materialId: layer.dominantMaterialId,
      materialName,
      patternKind: soilPatternKind(layer.dominantMaterialId),
      hexColor: materialHexString(layer.dominantMaterialId),
      isFracturedRock,
      isBedrock,
      isSealed,
      topDepthM: layer.topDepthM.mean,
      thicknessM: layer.thicknessM.mean,
      topDepthLabel: formatFixedLocale(layer.topDepthM.mean, 2, locale),
      thicknessLabel: formatThicknessM(layer.thicknessM.mean, locale),
      satMean: layer.saturation.mean,
      satMin: layer.saturation.min,
      satMax: layer.saturation.max,
      satPctLabel: isBedrock || isSealed ? '' : `${pct(layer.saturation.mean)} %`,
      waterLabel: waterLabelFor(layer, isBedrock, isSealed, isArea, t),
      explanation,
      ksLabel: formatKsMmPerHr(layer.ksGeoMeanMs, locale),
    };
  });
}
