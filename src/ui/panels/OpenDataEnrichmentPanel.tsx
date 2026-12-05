import { type ReactNode } from 'react';
import { type Locale, type Translator } from '../../i18n/i18n';
import {
  estimateBuildingKeep,
  type OpenMeteoMode,
  type OpenMeteoResult,
  type OsmFeatureCollection,
} from '../../io/openData/demFetcher';
import { useElapsedSeconds } from './useElapsedSeconds';

export interface OpenDataEnrichmentPanelProps {
  readonly locale: Locale;
  readonly t: Translator;
  /** Simulation cell size [m] of the staged grid (for the small-building preview), null when no grid fits. */
  readonly cellSizeM: number | null;
  readonly osm: OsmFeatureCollection | null;
  readonly osmInclude: boolean;
  readonly osmLoading: boolean;
  readonly osmError: string | null;
  readonly meteoMode: OpenMeteoMode;
  readonly meteoStartDate: string;
  readonly meteoEndDate: string;
  readonly meteo: OpenMeteoResult | null;
  readonly meteoInclude: boolean;
  readonly meteoLoading: boolean;
  readonly meteoError: string | null;
  readonly onFetchOsm: () => void;
  readonly onToggleOsmInclude: (include: boolean) => void;
  readonly onChangeMeteoMode: (mode: OpenMeteoMode) => void;
  readonly onChangeMeteoDates: (startDate: string, endDate: string) => void;
  readonly onFetchMeteo: () => void;
  readonly onToggleMeteoInclude: (include: boolean) => void;
  /** Extra enrichment rows (e.g. the soil override row). */
  readonly children?: ReactNode;
}

function fmtNum(val: number, digits: number, locale: Locale): string {
  const s = val.toFixed(digits);
  return locale === 'de' ? s.replace('.', ',') : s;
}

/** Calm optional enrichment controls for OSM Overpass features, Open-Meteo rainfall/temperature (+ soil row via children). */
export function OpenDataEnrichmentPanel(props: OpenDataEnrichmentPanelProps) {
  const {
    locale, t, cellSizeM, osm, osmInclude, osmLoading, osmError,
    meteoMode, meteoStartDate, meteoEndDate, meteo, meteoInclude, meteoLoading, meteoError,
    onFetchOsm, onToggleOsmInclude, onChangeMeteoMode, onChangeMeteoDates, onFetchMeteo, onToggleMeteoInclude, children,
  } = props;

  const keep = osm && cellSizeM && osm.counts.buildings > 0 ? estimateBuildingKeep(osm.buildings, cellSizeM) : null;
  const osmElapsedSec = useElapsedSeconds(osmLoading);
  const osmTotal = osm
    ? osm.counts.waterways + osm.counts.buildings + osm.counts.landuse + osm.counts.defences
    : 0;

  return (
    <section className="hs-opendata-enrich" aria-label={t('panel.openData.enrichTitle')}>

      <div className="hs-opendata-enrich-row">
        <div className="hs-opendata-enrich-head">
          <span className="hs-field-value">{t('panel.openData.osmLabel')}</span>
          <button
            type="button"
            className="hs-btn hs-btn-compact"
            disabled={osmLoading}
            onClick={onFetchOsm}
          >
            {osmLoading ? t('panel.openData.osmFetching') : t('panel.openData.osmFetchBtn')}
          </button>
        </div>
        {osmLoading ? (
          <p className="hs-helper-text" role="status">
            {t(osm?.defencesPending ? 'panel.openData.osmDefencesPending' : 'panel.openData.osmWaiting', { seconds: osmElapsedSec })}
          </p>
        ) : null}
        {osm ? (
          <>
            <p className="hs-helper-text">
              {osmTotal > 0
                ? t('panel.openData.osmSummary', {
                    waterways: osm.counts.waterways,
                    buildings: osm.counts.buildings,
                    landuse: osm.counts.landuse,
                    defences: osm.defencesPending ? '…' : osm.defencesUnavailable ? '–' : osm.counts.defences,
                  })
                : t('panel.openData.osmEmpty')}
            </p>
            {keep && keep.small > 0 ? (
              <p className="hs-helper-text">
                {t('panel.openData.osmSmallBuildings', {
                  cell: fmtNum(cellSizeM ?? 0, 1, locale), kept: keep.kept, small: keep.small,
                  minArea: Math.round(keep.minAreaM2),
                })}
              </p>
            ) : null}
            {osm.defencesUnavailable ? <p className="hs-helper-text">{t('panel.openData.osmNoDefences')}</p> : null}
            {osmTotal > 0 ? (
              <label className="hs-opendata-check">
                <input
                  type="checkbox"
                  checked={osmInclude}
                  onChange={(e) => onToggleOsmInclude(e.target.checked)}
                />
                <span>{t('panel.openData.osmInclude')}</span>
              </label>
            ) : null}
          </>
        ) : (
          <p className="hs-helper-text">{t('panel.openData.osmHint')}</p>
        )}
        {osmError ? <div className="hs-banner hs-banner-err" role="alert"><span>{osmError}</span></div> : null}
      </div>

      <div className="hs-opendata-enrich-row">
        <div className="hs-opendata-enrich-head">
          <span className="hs-field-value">{t('panel.openData.meteoLabel')}</span>
          <div className="hs-opendata-btn-pair">
            <button
              type="button"
              className={`hs-btn hs-btn-compact ${meteoMode === 'forecast' ? 'hs-btn-active' : ''}`}
              aria-pressed={meteoMode === 'forecast'}
              onClick={() => onChangeMeteoMode('forecast')}
            >
              {t('panel.openData.meteoModeForecast')}
            </button>
            <button
              type="button"
              className={`hs-btn hs-btn-compact ${meteoMode === 'historical' ? 'hs-btn-active' : ''}`}
              aria-pressed={meteoMode === 'historical'}
              onClick={() => onChangeMeteoMode('historical')}
            >
              {t('panel.openData.meteoModeHistorical')}
            </button>
            <button
              type="button"
              className="hs-btn hs-btn-compact"
              disabled={meteoLoading}
              onClick={onFetchMeteo}
            >
              {meteoLoading ? t('panel.openData.meteoFetching') : t('panel.openData.meteoFetchBtn')}
            </button>
          </div>
        </div>
        {meteoMode === 'historical' ? (
          <div className="hs-opendata-dates">
            <label className="hs-opendata-coord-field">
              <span>{t('panel.openData.meteoStart')}</span>
              <input
                type="date"
                className="hs-text-input"
                value={meteoStartDate}
                onChange={(e) => onChangeMeteoDates(e.target.value, meteoEndDate < e.target.value ? e.target.value : meteoEndDate)}
              />
            </label>
            <label className="hs-opendata-coord-field">
              <span>{t('panel.openData.meteoEnd')}</span>
              <input
                type="date"
                className="hs-text-input"
                value={meteoEndDate}
                min={meteoStartDate}
                onChange={(e) => onChangeMeteoDates(meteoStartDate, e.target.value)}
              />
            </label>
          </div>
        ) : null}
        {meteo ? (
          <>
            <p className="hs-helper-text">
              {t('panel.openData.meteoSummary', {
                hours: fmtNum(meteo.durationHours, 0, locale),
                totalMm: fmtNum(meteo.totalPrecipitationMm, 1, locale),
                peakMmHr: fmtNum(meteo.peakIntensityMmPerHr, 1, locale),
                minT: fmtNum(meteo.minTempC, 1, locale),
                maxT: fmtNum(meteo.maxTempC, 1, locale),
                elevM: Math.round(meteo.referenceElevationM),
              })}
            </p>
            <label className="hs-opendata-check">
              <input
                type="checkbox"
                checked={meteoInclude}
                onChange={(e) => onToggleMeteoInclude(e.target.checked)}
              />
              <span>{t('panel.openData.meteoInclude')}</span>
            </label>
          </>
        ) : null}
        {meteoError ? <div className="hs-banner hs-banner-err" role="alert"><span>{meteoError}</span></div> : null}
      </div>
      {children}
    </section>
  );
}
