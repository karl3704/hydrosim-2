import { type Locale, type Translator } from '../../i18n/i18n';
import { type ResampleGridPlan } from '../../io/lidarImport';
import {
  type OpenDataDemFetchResult,
  type OpenMeteoMode,
  type OpenMeteoResult,
  type OsmFeatureCollection,
} from '../../io/openData/demFetcher';
import { LidarPreviewCanvas } from './LidarPreviewCanvas';
import { OpenDataEnrichmentPanel } from './OpenDataEnrichmentPanel';
import { OpenDataSoilPanel } from './OpenDataSoilPanel';
import { type OpenDataSoilState } from './useOpenDataSoil';

export interface OpenDataStagedPreviewProps {
  readonly locale: Locale;
  readonly t: Translator;
  readonly fetched: OpenDataDemFetchResult;
  readonly stagedPlan: ResampleGridPlan | null;
  readonly scenarioName: string;
  readonly targetSize: number;
  readonly gridSizes: readonly number[];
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
  readonly soil: OpenDataSoilState;
  readonly onChangeName: (name: string) => void;
  readonly onChangeGridSize: (size: number) => void;
  readonly onFetchOsm: () => void;
  readonly onToggleOsmInclude: (include: boolean) => void;
  readonly onChangeMeteoMode: (mode: OpenMeteoMode) => void;
  readonly onChangeMeteoDates: (startDate: string, endDate: string) => void;
  readonly onFetchMeteo: () => void;
  readonly onToggleMeteoInclude: (include: boolean) => void;
  readonly onBack: () => void;
  readonly onConfirm: () => void;
}

function fmtNum(val: number, digits: number, locale: Locale): string {
  const s = val.toFixed(digits);
  return locale === 'de' ? s.replace('.', ',') : s;
}

/** Stage-2 relief preview, optional OSM/Open-Meteo/soil layers (with manual soil overrides), and final confirmation. */
export function OpenDataStagedPreview(props: OpenDataStagedPreviewProps) {
  const {
    locale, t, fetched, stagedPlan, scenarioName, targetSize, gridSizes,
    osm, osmInclude, osmLoading, osmError,
    meteoMode, meteoStartDate, meteoEndDate, meteo, meteoInclude, meteoLoading, meteoError, soil,
    onChangeName, onChangeGridSize, onFetchOsm, onToggleOsmInclude,
    onChangeMeteoMode, onChangeMeteoDates, onFetchMeteo, onToggleMeteoInclude,
    onBack, onConfirm,
  } = props;

  return (
    <div className="hs-opendata-staged">
      <LidarPreviewCanvas
        dem={fetched.dem}
        minElevationM={fetched.summary.minElevationM}
        maxElevationM={fetched.summary.maxElevationM}
        sourceCropPx={stagedPlan?.sourceCropPx ?? [0, 0, fetched.dem.width, fetched.dem.height]}
        ariaLabel={t('panel.lidar.previewAria')}
      />
      <div className="hs-lidar-meta-row">
        <span>
          {t('panel.lidar.elevationRange', {
            min: Math.round(fetched.summary.minElevationM),
            max: Math.round(fetched.summary.maxElevationM),
          })}
        </span>
        <span>
          {t('panel.openData.tilesMeta', {
            tiles: fetched.tileCount,
            crs: fetched.summary.crs ?? 'WGS84',
          })}
        </span>
        {stagedPlan ? (
          <span className="hs-field-value">
            {t('panel.lidar.outputMeta', {
              nx: stagedPlan.nx,
              ny: stagedPlan.ny,
              dx: fmtNum(stagedPlan.dx, 1, locale),
            })}
          </span>
        ) : null}
      </div>
      <div className="hs-opendata-controls">
        <label className="hs-opendata-coord-field">
          <span>{t('panel.openData.nameLabel')}</span>
          <input
            type="text"
            maxLength={80}
            className="hs-text-input"
            value={scenarioName}
            onChange={(e) => onChangeName(e.target.value)}
          />
        </label>
        <div className="hs-lidar-group">
          <span className="hs-group-label">{t('panel.lidar.gridSize')}</span>
          <div className="hs-grid-3" role="group" aria-label={t('panel.lidar.gridSize')}>
            {gridSizes.map((sz) => (
              <button
                key={sz}
                type="button"
                className={`hs-btn hs-btn-compact ${targetSize === sz ? 'hs-btn-active' : ''}`}
                aria-pressed={targetSize === sz}
                onClick={() => onChangeGridSize(sz)}
              >
                {sz}²
              </button>
            ))}
          </div>
        </div>
      </div>
      <OpenDataEnrichmentPanel
        locale={locale} t={t} areaKm2={fetched.metrics.areaKm2}
        osm={osm} osmInclude={osmInclude} osmLoading={osmLoading} osmError={osmError}
        meteoMode={meteoMode} meteoStartDate={meteoStartDate} meteoEndDate={meteoEndDate}
        meteo={meteo} meteoInclude={meteoInclude} meteoLoading={meteoLoading} meteoError={meteoError}
        onFetchOsm={onFetchOsm} onToggleOsmInclude={onToggleOsmInclude}
        onChangeMeteoMode={onChangeMeteoMode} onChangeMeteoDates={onChangeMeteoDates}
        onFetchMeteo={onFetchMeteo} onToggleMeteoInclude={onToggleMeteoInclude}
      >
        <OpenDataSoilPanel locale={locale} t={t} soil={soil} />
      </OpenDataEnrichmentPanel>
      {!stagedPlan ? (
        <div className="hs-banner hs-banner-err" role="alert">
          <span>{t('error.lidarGridTooCoarse')}</span>
        </div>
      ) : null}
      <footer className="hs-opendata-foot">
        <span className="hs-v2-note">{t('panel.openData.attribution')}</span>
        <div className="hs-opendata-btn-pair">
          <button type="button" className="hs-btn hs-btn-compact" onClick={onBack}>
            {t('panel.openData.backBtn')}
          </button>
          <button
            type="button"
            className="hs-btn hs-btn-compact hs-btn-primary"
            disabled={!stagedPlan || osmLoading || meteoLoading || soil.loading}
            onClick={onConfirm}
          >
            {t('panel.openData.loadBtn')}
          </button>
        </div>
      </footer>
    </div>
  );
}
