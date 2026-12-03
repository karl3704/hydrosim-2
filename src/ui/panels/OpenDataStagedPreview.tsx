import { type Locale, type Translator } from '../../i18n/i18n';
import { type ResampleGridPlan } from '../../io/lidarImport';
import { type OpenDataDemFetchResult } from '../../io/openData/demFetcher';
import { LidarPreviewCanvas } from './LidarPreviewCanvas';

export interface OpenDataStagedPreviewProps {
  readonly locale: Locale;
  readonly t: Translator;
  readonly fetched: OpenDataDemFetchResult;
  readonly stagedPlan: ResampleGridPlan | null;
  readonly scenarioName: string;
  readonly targetSize: number;
  readonly gridSizes: readonly number[];
  readonly onChangeName: (name: string) => void;
  readonly onChangeGridSize: (size: number) => void;
  readonly onBack: () => void;
  readonly onConfirm: () => void;
}

function fmtNum(val: number, digits: number, locale: Locale): string {
  const s = val.toFixed(digits);
  return locale === 'de' ? s.replace('.', ',') : s;
}

/** Stage-2 relief preview and final grid/name confirmation for a fetched online DEM. */
export function OpenDataStagedPreview(props: OpenDataStagedPreviewProps) {
  const {
    locale, t, fetched, stagedPlan, scenarioName, targetSize, gridSizes,
    onChangeName, onChangeGridSize, onBack, onConfirm,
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
            disabled={!stagedPlan}
            onClick={onConfirm}
          >
            {t('panel.openData.loadBtn')}
          </button>
        </div>
      </footer>
    </div>
  );
}
