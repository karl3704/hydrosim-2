import { type ColumnProfileSnapshot, type MapLayerMode } from '../../core/inspect/columnTypes';
import { SOIL_MATERIAL_IDS, SOIL_MATERIALS } from '../../core/state/soilProfiles';
import { VEGETATION_SPECS } from '../../core/state/vegetationSpecs';
import { type Locale, type Translator, translateDynamic } from '../../i18n/i18n';
import { classifyWaterwayStage } from '../../renderer/mapLayers';
import { type SurfaceProbeSample } from '../../renderer/rendererContracts';
import { formatAreaM2, formatFixedLocale, formatSnowMm } from '../formatters';

export type MoistureStateKey = 'dry' | 'moist' | 'wet' | 'saturated';
export type CompassDirKey = 'N' | 'NE' | 'E' | 'SE' | 'S' | 'SW' | 'W' | 'NW';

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

const COMPASS_KEYS: readonly CompassDirKey[] = ['E', 'SE', 'S', 'SW', 'W', 'NW', 'N', 'NE'];

export function classifyMoistureState(sat01: number): MoistureStateKey {
  if (!Number.isFinite(sat01) || sat01 < 0.25) return 'dry';
  if (sat01 < 0.65) return 'moist';
  if (sat01 < 0.95) return 'wet';
  return 'saturated';
}

/** Maps grid velocity (+x = East, +y = South) to an 8-point compass direction key. */
export function classifyCompassDirection(vx: number, vy: number): CompassDirKey {
  const angle = Math.atan2(vy, vx);
  const octant = ((Math.round((angle * 4) / Math.PI) % 8) + 8) % 8;
  return COMPASS_KEYS[octant]!;
}

/** Formats water depth into plain human-readable units (mm / cm / m). */
export function formatWaterDepthPlain(depthM: number, locale: Locale): string {
  if (!Number.isFinite(depthM) || depthM <= 1e-4) return locale === 'de' ? '0 cm' : '0 cm';
  if (depthM < 0.01) {
    const mm = depthM * 1000;
    return mm < 1 ? '< 1 mm' : `${Math.round(mm)} mm`;
  }
  if (depthM < 1.0) {
    const cm = depthM * 100;
    return cm < 10 ? `${formatFixedLocale(cm, 1, locale)} cm` : `${Math.round(cm)} cm`;
  }
  return `${formatFixedLocale(depthM, 2, locale)} m`;
}

function formatDepthMShort(depthM: number, locale: Locale): string {
  return `${formatFixedLocale(depthM, 1, locale)} m`;
}

function formatSpeedPlain(speedMs: number, locale: Locale): string {
  return `${formatFixedLocale(speedMs, speedMs >= 10 ? 1 : 2, locale)} m/s`;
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

  const hMean = snapshot.surface.waterDepthM.mean;
  const spdMean = snapshot.surface.speedMs.mean;
  let waterVal = t('inspect.surfaceWaterDry');
  if (hMean > 1e-4) {
    const depthStr = formatWaterDepthPlain(hMean, locale);
    if (spdMean >= 0.05) {
      const dirKey = classifyCompassDirection(snapshot.surface.velocityXMs, snapshot.surface.velocityYMs);
      waterVal = t('inspect.surfaceWaterFlow', {
        depth: depthStr,
        speed: formatSpeedPlain(spdMean, locale),
        dir: t(`inspect.dir.${dirKey}`),
      });
    } else {
      waterVal = t('inspect.surfaceWaterStill', { depth: depthStr });
    }
  }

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
  const landcoverLabel = veg ? translateDynamic(locale, veg.nameKey) : '—';
  const detailRows: InspectorKvRow[] = [
    {
      id: 'elevation',
      label: t('inspect.detail.elevation'),
      value: `${formatFixedLocale(snapshot.surface.elevationM.mean, 1, locale)} m`,
    },
    { id: 'landcover', label: t('inspect.detail.landcover'), value: landcoverLabel },
    {
      id: 'infilRate',
      label: t('inspect.detail.infilRate'),
      value: `${formatFixedLocale(snapshot.infiltrationRateMmPerHr.mean, 1, locale)} mm/h`,
    },
    {
      id: 'cumInfil',
      label: t('inspect.detail.cumInfil'),
      value: `${formatFixedLocale(snapshot.cumInfiltrationM.mean * 1000, 1, locale)} mm`,
    },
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
    surfaceWaterDepthM: hMean,
  };
}

/** Formats the zero-Worker-message HoverProbe tooltip string for a single hovered cell. */
export function formatHoverProbeText(
  sample: SurfaceProbeSample,
  mapLayer: MapLayerMode,
  locale: Locale,
  t: Translator,
): string {
  const parts: string[] = [];
  const stage = classifyWaterwayStage(sample.waterDepthM, sample.speedMs, sample.channelMask);
  if (!stage) {
    parts.push(t('probe.dry'));
  } else if (stage === 'pondedRain') {
    parts.push(t('probe.pondedRain', { depth: formatWaterDepthPlain(sample.waterDepthM, locale) }));
  } else {
    parts.push(t('probe.waterDepth', { depth: formatWaterDepthPlain(sample.waterDepthM, locale) }));
    if (sample.speedMs >= 0.05) {
      const dirKey = classifyCompassDirection(sample.velXMs, sample.velYMs);
      parts.push(
        t('probe.flowing', {
          speed: formatSpeedPlain(sample.speedMs, locale),
          dir: t(`inspect.dir.${dirKey}`),
        }),
      );
    }
  }

  const moist =
    mapLayer === 'soilMoisture' && sample.overlayScalar !== null && sample.overlayScalar >= 0
      ? sample.overlayScalar
      : sample.surfaceMoisture;
  const pct = Math.round(Math.max(0, Math.min(1, moist)) * 100);
  const state = t(`inspect.state.${classifyMoistureState(moist)}`);
  parts.push(t('probe.soilMoisture', { pct, state }));

  if (mapLayer === 'subsurface') {
    if (sample.overlayScalar !== null && sample.overlayScalar >= 0) {
      parts.push(t('probe.gwDepth', { depth: formatDepthMShort(sample.overlayScalar, locale) }));
    }
    if (sample.bedrockDepthM !== null && sample.bedrockDepthM >= 0 && sample.bedrockDepthM < 1.0) {
      parts.push(t('probe.bedrockShallow', { depth: formatDepthMShort(sample.bedrockDepthM, locale) }));
    }
  }

  return parts.join(' · ');
}
