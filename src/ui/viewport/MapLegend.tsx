import { type Translator } from '../../i18n/i18n';
import { WATERWAYS_STAGES, type MapLayerMode, type WaterwayStageId } from '../../renderer/mapLayers';

export interface MapLegendProps {
  readonly t: Translator;
  readonly activeLayer: MapLayerMode;
  readonly hasDefencesOnMap: boolean;
}

const STAGE_SWATCH_CLASS: Readonly<Record<WaterwayStageId, string>> = {
  slopeRunoff: 'hs-swatch-slope-runoff',
  pondedRain: 'hs-swatch-ponded-rain',
  overbankFlood: 'hs-swatch-overbank',
  riverChannel: 'hs-swatch-river-channel',
};

const STAGE_LABEL_KEY: Readonly<Record<WaterwayStageId, 'map.legend.slopeRunoff' | 'map.legend.pondedRain' | 'map.legend.overbankFlood' | 'map.legend.riverChannel'>> = {
  slopeRunoff: 'map.legend.slopeRunoff',
  pondedRain: 'map.legend.pondedRain',
  overbankFlood: 'map.legend.overbankFlood',
  riverChannel: 'map.legend.riverChannel',
};

/**
 * Single context-sensitive bottom-right map legend (Review #7 §4.1 & §5).
 * Always shows at most one legend (<= 5 entries) matching the active map layer.
 */
export function MapLegend(props: MapLegendProps) {
  const { t, activeLayer, hasDefencesOnMap } = props;

  if (activeLayer === 'waterways') {
    return (
      <div className="hs-float-card hs-map-legend" aria-label={t('map.legend.waterwaysTitle')}>
        <span className="hs-legend-title">{t('map.legend.waterwaysTitle')}</span>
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

  if (hasDefencesOnMap) {
    return (
      <div className="hs-float-card hs-map-legend" aria-label={t('legend.title')}>
        <span className="hs-legend-title">{t('legend.title')}</span>
        <div className="hs-legend-items">
          <span className="hs-legend-item">
            <span className="hs-legend-swatch hs-swatch-levee" aria-hidden="true" />
            {t('legend.levee')}
          </span>
          <span className="hs-legend-item">
            <span className="hs-legend-swatch hs-swatch-wall" aria-hidden="true" />
            {t('legend.floodwall')}
          </span>
          <span className="hs-legend-item">
            <span className="hs-legend-swatch hs-swatch-mobile" aria-hidden="true" />
            {t('legend.mobile')}
          </span>
          <span className="hs-legend-item">
            <span className="hs-legend-swatch hs-swatch-sill" aria-hidden="true" />
            {t('legend.spillwaySill')}
          </span>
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
