import { type ColumnProfileSnapshot } from '../../core/inspect/columnTypes';
import { VEGETATION_SPECS } from '../../core/state/vegetationSpecs';
import { type Locale, type Translator, translateDynamic } from '../../i18n/i18n';
import { formatAreaM2, formatFixedLocale, formatSnowMm } from '../formatters';
import { buildLayerRows, type InspectorLayerRow } from './columnLayerRows';
import {
  formatInfiltrationRow,
  formatSurfaceWaterRow,
  isTopSealed,
  representativeWaterDepthM,
} from './columnSummary';
import {
  classifyCompassDirection,
  classifyMoistureState,
  formatDepthMShort,
  formatHoverProbeLines,
  formatHoverProbeText,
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

export type { InspectorLayerRow };

/** What the top face of the soil block shows. */
export type ColumnTopKind = 'grass' | 'crop' | 'asphalt' | 'bare' | 'snow';

/** Plain-language hover explanations for the non-layer parts of the drawing. */
export interface ColumnHints {
  readonly water: string;
  readonly groundwater: string;
  readonly rock: string;
  readonly scale: string;
  readonly surface: string;
}

export interface ColumnInspectorViewModel {
  readonly title: string;
  readonly isArea: boolean;
  readonly summaryRows: readonly InspectorKvRow[];
  readonly detailRows: readonly InspectorKvRow[];
  readonly layers: readonly InspectorLayerRow[];
  readonly totalDepthM: number;
  readonly groundwaterDepthM: number | null;
  readonly groundwaterLabel: string;
  readonly isPerched: boolean;
  readonly surfaceWaterDepthM: number;
  /** Short label for the flood prism, e.g. `12 cm water` (null when dry). */
  readonly surfaceWaterLabel: string | null;
  readonly topKind: ColumnTopKind;
  readonly topLabel: string;
  readonly bedrockDepthM: number | null;
  /** Bedrock shallower than 1 m below ground (marked in the drawing). */
  readonly shallowRock: boolean;
  readonly hints: ColumnHints;
  /** Unique material ids present (comma-joined) — memo key for the SVG pattern defs. */
  readonly materialKey: string;
}

/** Bedrock this close to the surface gets an explicit "shallow rock" marker. */
export const SHALLOW_ROCK_DEPTH_M = 1.0;

const LANDUSE_TOP_KIND: Readonly<Record<number, ColumnTopKind>> = { 0: 'bare', 3: 'crop' };

function classifyTopKind(snapshot: ColumnProfileSnapshot): ColumnTopKind {
  if (isTopSealed(snapshot)) return 'asphalt';
  if (snapshot.surface.snowSweM.mean > 0.005) return 'snow';
  return LANDUSE_TOP_KIND[snapshot.surface.dominantLanduse] ?? 'grass';
}

function buildDetailRows(snapshot: ColumnProfileSnapshot, landcover: string, locale: Locale, t: Translator): InspectorKvRow[] {
  const bedrockVal = snapshot.bedrockDepthM
    ? t('inspect.bedrockValue', { depth: formatDepthMShort(snapshot.bedrockDepthM.mean, locale) })
    : t('inspect.bedrockNone');
  const rows: InspectorKvRow[] = [
    { id: 'elevation', label: t('inspect.detail.elevation'), value: `${formatFixedLocale(snapshot.surface.elevationM.mean, 1, locale)} m` },
    { id: 'landcover', label: t('inspect.detail.landcover'), value: landcover },
    { id: 'bedrock', label: t('inspect.bedrock'), value: bedrockVal, title: t('inspect.bedrockTitle') },
    { id: 'infilRate', label: t('inspect.detail.infilRate'), value: `${formatFixedLocale(snapshot.infiltrationRateMmPerHr.mean, 1, locale)} mm/h` },
    { id: 'cumInfil', label: t('inspect.detail.cumInfil'), value: `${formatFixedLocale(snapshot.cumInfiltrationM.mean * 1000, 1, locale)} mm` },
  ];
  if (snapshot.surface.snowSweM.max > 1e-4) {
    rows.push({
      id: 'snow',
      label: t('inspect.detail.snow'),
      value: formatSnowMm(snapshot.surface.snowSweM.mean * 1000, locale),
    });
  }
  return rows;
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

  const rootPct = Math.round(Math.max(0, Math.min(1, snapshot.rootZoneSaturation.mean)) * 100);
  const rootState = t(`inspect.state.${classifyMoistureState(snapshot.rootZoneSaturation.mean)}`);
  const isPerched = snapshot.perchedFraction > 0.5;
  const gwDepth = snapshot.groundwaterDepthM ? formatDepthMShort(snapshot.groundwaterDepthM.mean, locale) : '';
  const gwVal = snapshot.groundwaterDepthM
    ? t(isPerched ? 'inspect.groundwaterPerched' : 'inspect.groundwaterValue', { depth: gwDepth })
    : t('inspect.groundwaterNone');

  const summaryRows: InspectorKvRow[] = [
    { id: 'surfaceWater', label: t('inspect.surfaceWater'), value: formatSurfaceWaterRow(snapshot, locale, t), title: t('inspect.hint.water') },
    { id: 'infiltration', label: t('inspect.infil'), value: formatInfiltrationRow(snapshot, locale, t), title: t('inspect.infilTitle') },
    {
      id: 'rootZone',
      label: t('inspect.rootZone'),
      value: t('inspect.rootZoneValue', { pct: rootPct, state: rootState }),
      title: t('inspect.rootZoneTitle'),
    },
    { id: 'groundwater', label: t('inspect.groundwater'), value: gwVal, title: t('inspect.groundwaterTitle') },
  ];

  const veg = VEGETATION_SPECS[snapshot.surface.dominantLanduse];
  const landcover = veg ? translateDynamic(locale, veg.nameKey) : '—';
  const topKind = classifyTopKind(snapshot);
  const layers = buildLayerRows(snapshot.layers, isArea, locale, t);
  const totalDepthM = layers.reduce((acc, l) => acc + Math.max(0, l.thicknessM), 0);
  const waterDepthM = representativeWaterDepthM(snapshot);
  const bedrockDepthM = snapshot.bedrockDepthM ? snapshot.bedrockDepthM.mean : null;

  return {
    title,
    isArea,
    summaryRows,
    detailRows: buildDetailRows(snapshot, landcover, locale, t),
    layers,
    totalDepthM,
    groundwaterDepthM: snapshot.groundwaterDepthM ? snapshot.groundwaterDepthM.mean : null,
    groundwaterLabel: gwDepth,
    isPerched,
    surfaceWaterDepthM: waterDepthM,
    surfaceWaterLabel:
      waterDepthM > 1e-3 ? t('inspect.waterOnTop', { depth: formatWaterDepthPlain(waterDepthM, locale) }) : null,
    topKind,
    topLabel: topKind === 'asphalt' ? t('inspect.top.sealed') : topKind === 'snow' ? t('inspect.top.snow') : landcover,
    bedrockDepthM,
    shallowRock: bedrockDepthM !== null && bedrockDepthM < SHALLOW_ROCK_DEPTH_M,
    hints: {
      water: t('inspect.hint.water'),
      groundwater: t(isPerched ? 'inspect.hint.perched' : 'inspect.hint.groundwater'),
      rock: t('inspect.hint.rock'),
      scale: t('inspect.hint.scale'),
      surface: t(`inspect.hint.top.${topKind}`),
    },
    materialKey: Array.from(new Set(layers.map((l) => l.materialId))).sort((a, b) => a - b).join(','),
  };
}

/** Plain-language caption for the hovered part of the drawing (`layer:<index>`, water, gw, rock, scale, surface). */
export function describeColumnHover(vm: ColumnInspectorViewModel, hoverId: string | null, t: Translator): string {
  if (hoverId === null) return t('inspect.hoverDefault');
  if (hoverId.startsWith('layer:')) {
    const index = Number(hoverId.slice(6));
    const layer = vm.layers.find((l) => l.index === index);
    if (!layer) return t('inspect.hoverDefault');
    return t('inspect.hoverLayer', {
      name: layer.materialName,
      thickness: layer.thicknessLabel,
      explanation: layer.explanation,
      water: layer.waterLabel,
    });
  }
  switch (hoverId) {
    case 'water': return vm.hints.water;
    case 'gw': return vm.hints.groundwater;
    case 'rock': return vm.hints.rock;
    case 'scale': return vm.hints.scale;
    case 'surface': return vm.hints.surface;
    default: return t('inspect.hoverDefault');
  }
}
