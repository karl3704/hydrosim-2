import { type Translator } from '../../i18n/i18n';
import { type BarrierVisualKind } from '../../renderer/barrierPlacement';
import {
  SOIL_MOISTURE_STAGES,
  SUBSURFACE_GW_STAGES,
  WATERWAYS_STAGES,
  type MapLayerMode,
  type WaterwayStageId,
} from '../../renderer/mapLayers';

export type LegendDefenceKind = 'levee' | 'floodwall' | 'mobile_barrier' | 'spillway_sill';

export interface MapLegendProps {
  readonly t: Translator;
  readonly activeLayer: MapLayerMode;
  readonly presentDefenceKinds: readonly LegendDefenceKind[];
  readonly hasShallowBedrock?: boolean;
}

/** Preserves lowercase SI unit "m" inside uppercase legend headings (Review #9 Nit). */
function renderLegendTitle(title: string) {
  const parts = title.split(/(\bm\b)/);
  return parts.map((part, idx) =>
    part === 'm' ? <span key={idx} className="hs-legend-unit">m</span> : part,
  );
}

const STAGE_SWATCH_CLASS: Readonly<Record<WaterwayStageId, string>> = {
  slopeRunoff: 'hs-swatch-slope-runoff',
  pondedRain: 'hs-swatch-ponded-rain',
  overbankFlood: 'hs-swatch-overbank',
  riverChannel: 'hs-swatch-river-channel',
};

const STAGE_LABEL_KEY: Readonly<
  Record<WaterwayStageId, 'map.legend.slopeRunoff' | 'map.legend.pondedRain' | 'map.legend.overbankFlood' | 'map.legend.riverChannel'>
> = {
  slopeRunoff: 'map.legend.slopeRunoff',
  pondedRain: 'map.legend.pondedRain',
  overbankFlood: 'map.legend.overbankFlood',
  riverChannel: 'map.legend.riverChannel',
};

const SOIL_LABEL_KEYS = [
  'map.legend.soilS0',
  'map.legend.soilS1',
  'map.legend.soilS2',
  'map.legend.soilS3',
  'map.legend.soilS4',
] as const;

const GW_LABEL_KEYS = [
  'map.legend.gw0',
  'map.legend.gw1',
  'map.legend.gw2',
  'map.legend.gw3',
] as const;

const DEFENCE_SWATCH_META: Readonly<
  Record<LegendDefenceKind, { readonly swatchClass: string; readonly labelKey: 'legend.levee' | 'legend.floodwall' | 'legend.mobile' | 'legend.spillwaySill' }>
> = {
  levee: { swatchClass: 'hs-swatch-levee', labelKey: 'legend.levee' },
  floodwall: { swatchClass: 'hs-swatch-wall', labelKey: 'legend.floodwall' },
  mobile_barrier: { swatchClass: 'hs-swatch-mobile', labelKey: 'legend.mobile' },
  spillway_sill: { swatchClass: 'hs-swatch-sill', labelKey: 'legend.spillwaySill' },
};

const DEFENCE_ORDER: readonly LegendDefenceKind[] = ['levee', 'floodwall', 'mobile_barrier', 'spillway_sill'];

/** Normalizes barrier visual kinds present in a scenario/v2 state into an ordered unique legend list. */
export function normalizeLegendDefenceKinds(kinds: Iterable<BarrierVisualKind | string>): LegendDefenceKind[] {
  const seen = new Set<LegendDefenceKind>();
  for (const k of kinds) {
    if (k === 'levee' || k === 'floodwall' || k === 'spillway_sill') seen.add(k);
    else if (k === 'mobile_barrier' || k === 'mobile_barrier_retracted') seen.add('mobile_barrier');
  }
  return DEFENCE_ORDER.filter((k) => seen.has(k));
}

/**
 * Single context-sensitive bottom-right map legend (Review #7 §4.1 & §5, Review #8 P2-7.1).
 * Always shows exactly one legend (<= 5 entries) matching the active MapLayerMode.
 */
export function MapLegend(props: MapLegendProps) {
  const { t, activeLayer, presentDefenceKinds, hasShallowBedrock = false } = props;

  if (activeLayer === 'waterways') {
    return (
      <div className="hs-float-card hs-map-legend" aria-label={t('map.legend.waterwaysTitle')}>
        <span className="hs-legend-title">{renderLegendTitle(t('map.legend.waterwaysTitle'))}</span>
        <div className="hs-legend-items">
          {WATERWAYS_STAGES.map((stage) => (
            <span key={stage.id} className="hs-legend-item">
              <span
                className={`hs-legend-swatch hs-waterways-swatch ${STAGE_SWATCH_CLASS[stage.id]}`}
                style={{ backgroundColor: stage.hex }}
                aria-hidden="true"
              />
              {t(STAGE_LABEL_KEY[stage.id])}
            </span>
          ))}
        </div>
      </div>
    );
  }

  if (activeLayer === 'soilMoisture') {
    return (
      <div className="hs-float-card hs-map-legend" aria-label={t('map.legend.soilMoistureTitle')}>
        <span className="hs-legend-title">{renderLegendTitle(t('map.legend.soilMoistureTitle'))}</span>
        <div className="hs-legend-items">
          {SOIL_MOISTURE_STAGES.map((stage, idx) => (
            <span key={stage.id} className="hs-legend-item">
              <span className="hs-legend-swatch hs-ramp-swatch" style={{ backgroundColor: stage.hex }} aria-hidden="true" />
              {t(SOIL_LABEL_KEYS[idx]!)}
            </span>
          ))}
        </div>
      </div>
    );
  }

  if (activeLayer === 'subsurface') {
    return (
      <div className="hs-float-card hs-map-legend" aria-label={t('map.legend.subsurfaceTitle')}>
        <span className="hs-legend-title">{renderLegendTitle(t('map.legend.subsurfaceTitle'))}</span>
        <div className="hs-legend-items">
          {SUBSURFACE_GW_STAGES.map((stage, idx) => (
            <span key={stage.id} className="hs-legend-item">
              <span className="hs-legend-swatch hs-ramp-swatch" style={{ backgroundColor: stage.hex }} aria-hidden="true" />
              {t(GW_LABEL_KEYS[idx]!)}
            </span>
          ))}
          {hasShallowBedrock ? (
            <span className="hs-legend-item">
              <span className="hs-legend-swatch hs-swatch-bedrock-hatch" aria-hidden="true" />
              {t('map.legend.shallowBedrock')}
            </span>
          ) : null}
        </div>
      </div>
    );
  }

  if (presentDefenceKinds.length > 0) {
    return (
      <div className="hs-float-card hs-map-legend" aria-label={t('legend.title')}>
        <span className="hs-legend-title">{t('legend.title')}</span>
        <div className="hs-legend-items">
          {presentDefenceKinds.map((kind) => {
            const meta = DEFENCE_SWATCH_META[kind];
            return (
              <span key={kind} className="hs-legend-item">
                <span className={`hs-legend-swatch ${meta.swatchClass}`} aria-hidden="true" />
                {t(meta.labelKey)}
              </span>
            );
          })}
        </div>
        <span className="hs-legend-note">{t('map.legend.turbidityNote')}</span>
      </div>
    );
  }

  return (
    <div className="hs-float-card hs-map-legend hs-legend-note-card">
      <span className="hs-legend-note">{t('map.legend.turbidityNote')}</span>
    </div>
  );
}
