import { type Locale, type Translator } from '../../i18n/i18n';
import {
  OPEN_DATA_REGION_PRESETS,
  type BboxMetrics,
  type GeoBbox,
  type OpenDataDemSource,
  type OpenDataFetchProgress,
  type OpenDataRegionPreset,
} from '../../io/openData/demFetcher';
import { gatedButtonProps } from '../DisabledReason';
import { DialogActionBar, DialogSection } from './DialogParts';
import { BboxMapCanvas, type BboxMapMode, type LonLat } from './BboxMapCanvas';

export type OpenDataErrorKey =
  | 'error.openDataInvalidBbox'
  | 'error.openDataTooLarge'
  | 'error.openDataNetwork'
  | 'error.openDataEmpty'
  | 'error.openDataDecode';

export interface OpenDataMapStageProps {
  readonly locale: Locale;
  readonly t: Translator;
  readonly bbox: GeoBbox;
  readonly metrics: BboxMetrics;
  readonly center: readonly [number, number];
  readonly zoom: number;
  readonly mapMode: BboxMapMode;
  readonly source: OpenDataDemSource;
  readonly targetSize: number;
  readonly gridSizes: readonly number[];
  readonly scenarioName: string;
  readonly fetching: boolean;
  readonly progress: OpenDataFetchProgress;
  readonly bboxErrorKey: OpenDataErrorKey | null;
  readonly fetchError: string | null;
  /** Catchment mode words the step hint differently (the dialog header already says what it is for). */
  readonly catchmentMode?: boolean;
  readonly onApplyPreset: (preset: OpenDataRegionPreset) => void;
  readonly onChangeMapMode: (mode: BboxMapMode) => void;
  readonly onChangeView: (center: readonly [number, number], zoom: number) => void;
  readonly onFitSelection: () => void;
  readonly onChangeBbox: (bbox: GeoBbox) => void;
  readonly shape: readonly LonLat[] | null;
  readonly onChangeShape: (shape: readonly LonLat[]) => void;
  readonly onUpdateCoord: (key: keyof GeoBbox, raw: string) => void;
  readonly onChangeSource: (source: OpenDataDemSource) => void;
  readonly onChangeGridSize: (size: number) => void;
  readonly onChangeName: (name: string) => void;
  readonly onClose: () => void;
  readonly onFetch: () => void;
}

function fmtNum(val: number, digits: number, locale: Locale): string {
  const s = val.toFixed(digits);
  return locale === 'de' ? s.replace('.', ',') : s;
}

/** Stage-1 map selector, DEM source/grid options, and collapsible WGS84 coordinate editor. */
export function OpenDataMapStage(props: OpenDataMapStageProps) {
  const {
    locale, t, bbox, metrics, center, zoom, mapMode, source, targetSize, gridSizes,
    scenarioName, fetching, progress, bboxErrorKey, fetchError, catchmentMode = false,
    onApplyPreset, onChangeMapMode, onChangeView, onFitSelection, onChangeBbox, shape, onChangeShape,
    onUpdateCoord, onChangeSource, onChangeGridSize, onChangeName, onClose, onFetch,
  } = props;

  const fetchReason = bboxErrorKey ? t('why.fixArea', { problem: t(bboxErrorKey) }) : null;
  const estDxM = Math.max(metrics.widthM, metrics.heightM) / Math.max(16, targetSize);

  return (
    <>
      <DialogSection n={1} title={t('panel.step.findPlace')} hint={t(catchmentMode ? 'panel.catchment.dialogStep1' : 'panel.step.findPlaceHint')}>
        <div className="hs-opendata-presets" role="group" aria-label={t('panel.openData.presetsLabel')}>
          <span className="hs-group-label">{t('panel.openData.presetsLabel')}</span>
          <div className="hs-opendata-chip-row">
            {OPEN_DATA_REGION_PRESETS.map((p) => (
              <button key={p.id} type="button" className="hs-hydro-chip" title={p.subtitle[locale]} onClick={() => onApplyPreset(p)}>
                {p.name[locale]}
              </button>
            ))}
          </div>
        </div>

        <div className="hs-opendata-map-wrap">
          <div className="hs-opendata-map-bar">
            <div className="hs-opendata-btn-pair" role="group">
              <button type="button" className={`hs-btn hs-btn-compact ${mapMode === 'pan' ? 'hs-btn-active' : ''}`} aria-pressed={mapMode === 'pan'} onClick={() => onChangeMapMode('pan')}>{t('panel.openData.modePan')}</button>
              <button type="button" className={`hs-btn hs-btn-compact ${mapMode === 'draw' ? 'hs-btn-active' : ''}`} aria-pressed={mapMode === 'draw'} onClick={() => onChangeMapMode('draw')}>{t('panel.openData.modeDraw')}</button>
              <button type="button" className={`hs-btn hs-btn-compact ${mapMode === 'shape' ? 'hs-btn-active' : ''}`} aria-pressed={mapMode === 'shape'} onClick={() => onChangeMapMode('shape')} data-tutorial-id="opendata-shape">{t('panel.openData.modeShape')}</button>
            </div>
            <div className="hs-opendata-btn-pair">
              <button type="button" className="hs-btn hs-btn-compact" aria-label={t('panel.openData.zoomOut')} onClick={() => onChangeView(center, Math.max(6, zoom - 1))}>−</button>
              <button type="button" className="hs-btn hs-btn-compact" aria-label={t('panel.openData.zoomIn')} onClick={() => onChangeView(center, Math.min(15, zoom + 1))}>+</button>
              <button type="button" className="hs-btn hs-btn-compact" onClick={onFitSelection}>{t('panel.openData.fitSelection')}</button>
            </div>
          </div>
          <BboxMapCanvas
            bbox={bbox} center={center} zoom={zoom} mode={mapMode} ariaLabel={t('panel.openData.mapAria')}
            onChangeView={onChangeView} onChangeBbox={onChangeBbox} shape={shape} onChangeShape={onChangeShape}
          />
          <div className="hs-lidar-meta-row">
            <span>{mapMode === 'draw' ? t('panel.openData.mapHintDraw') : mapMode === 'shape' ? t('panel.openData.mapHintShape') : t('panel.openData.mapHintPan')}</span>
            <span className="hs-field-value">
              {t('panel.openData.areaMeta', {
                wKm: fmtNum(metrics.widthM / 1000, 2, locale),
                hKm: fmtNum(metrics.heightM / 1000, 2, locale),
                areaKm2: fmtNum(metrics.areaKm2, 1, locale),
              })}
            </span>
          </div>
        </div>
      </DialogSection>
      <DialogSection n={2} title={t('panel.step.detailSource')}>
        <div className="hs-opendata-controls">
          <div className="hs-lidar-group">
            <span className="hs-group-label">{t('panel.openData.sourceLabel')}</span>
            <div className="hs-grid-2" role="group" aria-label={t('panel.openData.sourceLabel')}>
              <button type="button" className={`hs-btn hs-btn-compact ${source === 'terrarium' ? 'hs-btn-active' : ''}`} aria-pressed={source === 'terrarium'} onClick={() => onChangeSource('terrarium')}>{t('panel.openData.source.terrarium')}</button>
              <button type="button" className={`hs-btn hs-btn-compact ${source === 'copernicus-glo30' ? 'hs-btn-active' : ''}`} aria-pressed={source === 'copernicus-glo30'} onClick={() => onChangeSource('copernicus-glo30')}>{t('panel.openData.source.copernicus')}</button>
            </div>
          </div>
          <div className="hs-lidar-group">
            <span className="hs-field-row">
              <span className="hs-group-label">{t('panel.lidar.gridSize')}</span>
              <span className="hs-field-value">{t('panel.openData.estCell', { dx: fmtNum(estDxM, 1, locale) })}</span>
            </span>
            <div className="hs-grid-3 hs-grid-sizes" role="group" aria-label={t('panel.lidar.gridSize')}>
              {gridSizes.map((sz) => (
                <button key={sz} type="button" className={`hs-btn hs-btn-compact ${targetSize === sz ? 'hs-btn-active' : ''}`} aria-pressed={targetSize === sz} onClick={() => onChangeGridSize(sz)}>{sz}²</button>
              ))}
            </div>
          </div>
        </div>

        <details className="hs-details hs-details-nested">
          <summary className="hs-details-summary">
            <span>{t('panel.openData.coordsTitle')}</span>
            <span className="hs-preset-meta">{bbox.south.toFixed(3)}°–{bbox.north.toFixed(3)}°, {bbox.west.toFixed(3)}°–{bbox.east.toFixed(3)}°</span>
          </summary>
          <div className="hs-details-body">
            <div className="hs-opendata-coord-grid">
              {(['west', 'south', 'east', 'north'] as const).map((k) => (
                <label key={k} className="hs-opendata-coord-field">
                  <span>{t(`panel.openData.${k}`)}</span>
                  <input type="number" step="0.002" className="hs-input-num" value={Number(bbox[k].toFixed(4))} onChange={(e) => onUpdateCoord(k, e.target.value)} />
                </label>
              ))}
            </div>
            <label className="hs-opendata-coord-field">
              <span>{t('panel.openData.nameLabel')}</span>
              <input type="text" maxLength={80} className="hs-text-input" value={scenarioName} onChange={(e) => onChangeName(e.target.value)} />
            </label>
          </div>
        </details>
      </DialogSection>

      {fetchError ? <div className="hs-banner hs-banner-err" role="alert"><span>{fetchError}</span></div> : null}

      <p className="hs-v2-note">{t('panel.openData.attribution')}</p>
      <DialogActionBar reasonId="hs-opendata-fetch-why" reason={fetchReason}>
        <button type="button" className="hs-btn hs-btn-compact" onClick={onClose}>{t('action.cancel')}</button>
        <button type="button" className="hs-btn hs-btn-compact hs-btn-primary" data-tutorial-id="opendata-fetch"
          {...gatedButtonProps('hs-opendata-fetch-why', fetchReason, fetching)} onClick={onFetch}>
          {fetching ? t('panel.openData.fetching', { done: progress.completed, total: progress.total }) : t('panel.openData.fetchBtn')}
        </button>
      </DialogActionBar>
    </>
  );
}
