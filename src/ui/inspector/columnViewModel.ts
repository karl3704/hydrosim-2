import { type ColumnProfileSnapshot } from '../../core/inspect/columnTypes';
import { SOIL_MATERIAL_IDS, SOIL_MATERIALS } from '../../core/state/soilProfiles';
import { VEGETATION_SPECS } from '../../core/state/vegetationSpecs';
import { type Locale, type Translator, translateDynamic } from '../../i18n/i18n';
import { formatAreaM2, formatFixedLocale, formatSnowMm } from '../formatters';
import {
  classifyCompassDirection,
  classifyMoistureState,
  formatDepthMShort,
  formatHoverProbeLines,
  formatHoverProbeText,
  formatSpeedPlain,
  formatWaterDepthPlain,
  type CompassDirKey,
  type HoverProbeLines,
  type MoistureStateKey,
} from './hoverProbeFormat';

export {
  classifyCompassDirection,
  classifyMoistureState,
  formatHoverProbeLines,
  formatHoverProbeText,
  formatWaterDepthPlain,
  type CompassDirKey,
  type HoverProbeLines,
  type MoistureStateKey,
};

export interface InspectorKvRow {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly title?: string;
}

export interface InspectorLayerRow {
  readonly index: number;
  readonly materialName: string;
  readonly hexColor: string;
  readonly isFracturedRock: boolean;
  readonly isBedrock: boolean;
  readonly topDepthM: number;
  readonly thicknessM: number;
  readonly topDepthLabel: string;
  readonly satMean: number;
  readonly satMin: number;
  readonly satMax: number;
  readonly satPctLabel: string;
  readonly ksLabel: string;
}

export interface ColumnInspectorViewModel {
  readonly title: string;
  readonly isArea: boolean;
  readonly summaryRows: readonly InspectorKvRow[];
  readonly detailRows: readonly InspectorKvRow[];
  readonly layers: readonly InspectorLayerRow[];
  readonly totalDepthM: number;
  readonly groundwaterDepthM: number | null;
  readonly isPerched: boolean;
  readonly surfaceWaterDepthM: number;
}

function formatKsMmPerHr(ksMs: number, locale: Locale): string {
  if (!Number.isFinite(ksMs) || ksMs <= 0) return '0 mm/h';
  const mmHr = ksMs * 3_600_000;
  if (mmHr >= 100) return `${Math.round(mmHr)} mm/h`;
  if (mmHr >= 1) return `${formatFixedLocale(mmHr, 1, locale)} mm/h`;
  return `${formatFixedLocale(mmHr, 2, locale)} mm/h`;
}

function materialHexString(materialId: number): string {
  const mat = SOIL_MATERIALS[materialId] ?? SOIL_MATERIALS[4]!;
  return `#${mat.colorHex.toString(16).padStart(6, '0')}`;
}

function formatSurfaceWaterRow(snapshot: ColumnProfileSnapshot, locale: Locale, t: Translator): string {
  const { surface, cellCount } = snapshot;
  const isArea = cellCount > 1;
  if (isArea && surface.wetFraction <= 0) return t('inspect.surfaceWaterDry');
  if (isArea && surface.wetFraction < 0.995 && surface.wetWaterDepthM) {
    const pct = Math.max(1, Math.round(surface.wetFraction * 100));
    const depth = formatWaterDepthPlain(surface.wetWaterDepthM.max, locale);
    const maxSpeed = surface.wetSpeedMs?.max ?? 0;
    if (maxSpeed >= 0.05) {
      return t('inspect.surfaceWaterAreaFlow', { pct, depth, speed: formatSpeedPlain(maxSpeed, locale) });
    }
    return t('inspect.surfaceWaterAreaStill', { pct, depth });
  }
  const hMean = isArea && surface.wetWaterDepthM ? surface.wetWaterDepthM.mean : surface.waterDepthM.mean;
  const spdMean = isArea && surface.wetSpeedMs ? surface.wetSpeedMs.mean : surface.speedMs.mean;
  if (hMean <= 1e-4) return t('inspect.surfaceWaterDry');
  const depthStr = formatWaterDepthPlain(hMean, locale);
  if (spdMean >= 0.05) {
    const dirKey = classifyCompassDirection(surface.velocityXMs, surface.velocityYMs);
    return t('inspect.surfaceWaterFlow', {
      depth: depthStr,
      speed: formatSpeedPlain(spdMean, locale),
      dir: t(`inspect.dir.${dirKey}`),
    });
  }
  return t('inspect.surfaceWaterStill', { depth: depthStr });
}

/** Pure View-Model builder converting ColumnProfileSnapshot into localized plain-language rows. */
export function buildColumnViewModel(
  snapshot: ColumnProfileSnapshot,
  dxM: number,
  locale: Locale,
  t: Translator,
): ColumnInspectorViewModel {
  const isArea = snapshot.cellCount > 1;
  const dxStr = formatFixedLocale(dxM, Number.isInteger(dxM) ? 0 : 1, locale);
  const title = isArea
    ? t('inspect.title.area', { count: snapshot.cellCount, area: formatAreaM2(snapshot.areaM2, locale) })
    : t('inspect.title.cell', { w: dxStr, h: dxStr });

  const waterVal = formatSurfaceWaterRow(snapshot, locale, t);
  const rootPct = Math.round(Math.max(0, Math.min(1, snapshot.rootZoneSaturation.mean)) * 100);
  const rootState = t(`inspect.state.${classifyMoistureState(snapshot.rootZoneSaturation.mean)}`);
  const isPerched = snapshot.perchedFraction > 0.5;
  const gwVal = snapshot.groundwaterDepthM
    ? t(isPerched ? 'inspect.groundwaterPerched' : 'inspect.groundwaterValue', {
        depth: formatDepthMShort(snapshot.groundwaterDepthM.mean, locale),
      })
    : t('inspect.groundwaterNone');
  const bedrockVal = snapshot.bedrockDepthM
    ? t('inspect.bedrockValue', { depth: formatDepthMShort(snapshot.bedrockDepthM.mean, locale) })
    : t('inspect.bedrockNone');

  const summaryRows: InspectorKvRow[] = [
    { id: 'surfaceWater', label: t('inspect.surfaceWater'), value: waterVal },
    {
      id: 'rootZone',
      label: t('inspect.rootZone'),
      value: t('inspect.rootZoneValue', { pct: rootPct, state: rootState }),
      title: t('inspect.rootZoneTitle'),
    },
    { id: 'groundwater', label: t('inspect.groundwater'), value: gwVal, title: t('inspect.groundwaterTitle') },
    { id: 'bedrock', label: t('inspect.bedrock'), value: bedrockVal, title: t('inspect.bedrockTitle') },
  ];

  const veg = VEGETATION_SPECS[snapshot.surface.dominantLanduse];
  const detailRows: InspectorKvRow[] = [
    { id: 'elevation', label: t('inspect.detail.elevation'), value: `${formatFixedLocale(snapshot.surface.elevationM.mean, 1, locale)} m` },
    { id: 'landcover', label: t('inspect.detail.landcover'), value: veg ? translateDynamic(locale, veg.nameKey) : '—' },
    { id: 'infilRate', label: t('inspect.detail.infilRate'), value: `${formatFixedLocale(snapshot.infiltrationRateMmPerHr.mean, 1, locale)} mm/h` },
    { id: 'cumInfil', label: t('inspect.detail.cumInfil'), value: `${formatFixedLocale(snapshot.cumInfiltrationM.mean * 1000, 1, locale)} mm` },
  ];
  if (snapshot.surface.snowSweM.max > 1e-4) {
    detailRows.push({
      id: 'snow',
      label: t('inspect.detail.snow'),
      value: formatSnowMm(snapshot.surface.snowSweM.mean * 1000, locale),
    });
  }

  let totalDepthM = 0;
  const layers: InspectorLayerRow[] = snapshot.layers.map((layer) => {
    totalDepthM += Math.max(0, layer.thicknessM.mean);
    const mat = SOIL_MATERIALS[layer.dominantMaterialId];
    const baseName = mat ? translateDynamic(locale, mat.nameKey) : `#${layer.dominantMaterialId}`;
    const materialName =
      isArea && layer.dominantFraction < 0.995
        ? t('inspect.layer.mixed', { name: baseName, pct: Math.round(layer.dominantFraction * 100) })
        : baseName;
    const isBedrock = layer.dominantMaterialId === SOIL_MATERIAL_IDS.BEDROCK;
    const isFracturedRock = layer.dominantMaterialId === SOIL_MATERIAL_IDS.FRACTURED_ROCK;
    const pct = Math.round(Math.max(0, Math.min(1, layer.saturation.mean)) * 100);
    return {
      index: layer.index,
      materialName,
      hexColor: materialHexString(layer.dominantMaterialId),
      isFracturedRock,
      isBedrock,
      topDepthM: layer.topDepthM.mean,
      thicknessM: layer.thicknessM.mean,
      topDepthLabel: formatFixedLocale(layer.topDepthM.mean, 2, locale),
      satMean: layer.saturation.mean,
      satMin: layer.saturation.min,
      satMax: layer.saturation.max,
      satPctLabel: isBedrock ? '' : `${pct} %`,
      ksLabel: formatKsMmPerHr(layer.ksGeoMeanMs, locale),
    };
  });

  return {
    title,
    isArea,
    summaryRows,
    detailRows,
    layers,
    totalDepthM,
    groundwaterDepthM: snapshot.groundwaterDepthM ? snapshot.groundwaterDepthM.mean : null,
    isPerched,
    surfaceWaterDepthM: snapshot.surface.waterDepthM.mean,
  };
}
