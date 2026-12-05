import { type Locale, type Translator } from '../../i18n/i18n';
import { type ResampleGridPlan } from '../../io/lidarImport';
import {
  type OpenDataDemFetchResult,
  type OpenMeteoMode,
  type OpenMeteoResult,
  type OsmFeatureCollection,
} from '../../io/openData/demFetcher';
import { useMemo } from 'react';
import { type DomainEdgeMode } from '../../core/state/domainTypes';
import { polygonArea, type PolygonPoint } from '../../io/polygonMask';
import { estimateDeviceBudget, readDeviceProfile, type DeviceProfile } from '../../presets/deviceBudget';
import { gatedButtonProps } from '../DisabledReason';
import { DialogActionBar, DialogSection } from './DialogParts';
import { BudgetHints } from './BudgetHints';
import { CatchmentPad } from './CatchmentPad';
import { OutlinePad } from './OutlinePad';
import { OpenDataEnrichmentPanel } from './OpenDataEnrichmentPanel';
import { OpenDataSoilPanel } from './OpenDataSoilPanel';
import { RiverInflowPanel } from './RiverInflowPanel';
import { type OpenDataCatchmentState } from './useOpenDataCatchment';
import { type OpenDataSoilState } from './useOpenDataSoil';
import { type RiverInflowState } from './useRiverInflow';

export type OpenDataShapeMode = 'shape' | 'catchment';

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
  /** Polygon cut-out on the resampled grid (Session 25.1). */
  readonly outline: readonly PolygonPoint[] | null;
  readonly edge: DomainEdgeMode;
  readonly onChangeOutline: (outline: readonly PolygonPoint[] | null) => void;
  readonly onChangeEdge: (edge: DomainEdgeMode) => void;
  /** Own shape vs. catchment of a stream (Session 25.2). */
  readonly shapeMode: OpenDataShapeMode;
  readonly onChangeShapeMode: (mode: OpenDataShapeMode) => void;
  readonly catchment: OpenDataCatchmentState;
  /** Rivers entering from outside + downstream water level (Session 25.3). */
  readonly rivers: RiverInflowState;
}

/** Finest grid size that stays under 60 % of the memory budget and still runs at ≥ 20× real time. */
function suggestGridSize(widthM: number, heightM: number, sizes: readonly number[], device: DeviceProfile, fraction: number): number {
  const span = Math.max(widthM, heightM, 1);
  let best = sizes[0]!;
  for (const n of [...sizes].sort((a, b) => a - b)) {
    const nx = Math.max(16, Math.round(((n * widthM) / span) / 16) * 16);
    const ny = Math.max(16, Math.round(((n * heightM) / span) / 16) * 16);
    const est = estimateDeviceBudget({ nx, ny, dx: span / n, mapCells: Math.round(nx * ny * fraction) }, device);
    if (est.memoryMb <= 0.6 * est.budgetMb && est.approxSpeed >= 20) best = n;
  }
  return best;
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
    onBack, onConfirm, outline, edge, onChangeOutline, onChangeEdge, shapeMode, onChangeShapeMode, catchment, rivers,
  } = props;
  const device = useMemo(() => readDeviceProfile(typeof navigator !== 'undefined'
    ? navigator as unknown as { deviceMemory?: number; hardwareConcurrency?: number } : undefined), []);
  const catchmentFraction = catchment.outlet && catchment.mask ? catchment.outlet.insideCells / catchment.mask.length : 1;
  const fraction = shapeMode === 'catchment' ? Math.max(0.02, catchmentFraction)
    : outline ? Math.min(1, Math.max(0.02, Math.abs(polygonArea(outline)))) : 1;
  // Buildings/rivers already in, only the optional levee query still running → loading is allowed.
  const osmBlocking = osmLoading && !osm?.defencesPending;
  const loadingLayer = osmBlocking ? 'osm' : meteoLoading ? 'meteo' : soil.loading ? 'soil' : null;
  // Why "Load" is greyed out, and what to do (first missing criterion wins).
  const loadReason = !stagedPlan ? t('why.importGrid')
    : shapeMode === 'catchment' && !catchment.mask ? t('why.pickOutlet')
      : shapeMode === 'catchment' && catchment.problem === 'too_small' ? t('why.catchmentTooSmall')
        : shapeMode === 'catchment' && catchment.official.on && catchment.official.status === 'loading' ? t('why.officialLoading')
          : loadingLayer ? t('why.layerLoading', { what: t(`why.layer.${loadingLayer}`) }) : null;
  const budget = stagedPlan ? estimateDeviceBudget(
    { nx: stagedPlan.nx, ny: stagedPlan.ny, dx: stagedPlan.dx, mapCells: Math.round(stagedPlan.nx * stagedPlan.ny * fraction) }, device) : null;
  const suggested = suggestGridSize(fetched.metrics.widthM, fetched.metrics.heightM, gridSizes, device, fraction);
  const relief = useMemo(() => ({
    data: fetched.dem.data, width: fetched.dem.width, height: fetched.dem.height, noDataValue: fetched.dem.noDataValue,
    ...(stagedPlan ? { crop: stagedPlan.sourceCropPx } : {}),
  }), [fetched, stagedPlan]);
  const crop = stagedPlan?.sourceCropPx ?? [0, 0, fetched.dem.width, fetched.dem.height];
  const aspect = ((crop[2] - crop[0]) * fetched.dem.cellSizeX) / Math.max(1e-9, (crop[3] - crop[1]) * fetched.dem.cellSizeY);

  const riversWaitForOutlet = shapeMode === 'catchment' && !catchment.mask;
  const extrasLoaded = [osm && osmInclude, meteo && meteoInclude, soil.base.source === 'soilgrids'].filter(Boolean).length;

  return (
    <div className="hs-opendata-staged">
      <DialogSection n={1} title={t('panel.shape.modeLabel')}>
        <div data-tutorial-id="opendata-outline">
          <div className="hs-outline-modes hs-shape-modes" role="radiogroup" aria-label={t('panel.shape.modeLabel')} data-find="catchmentMode">
            {(['shape', 'catchment'] as const).map((m) => (
              <button key={m} type="button" role="radio" aria-checked={shapeMode === m}
                className={`hs-btn hs-btn-compact ${shapeMode === m ? 'hs-btn-active' : ''}`} onClick={() => onChangeShapeMode(m)}>
                {t(`panel.shape.mode.${m}`)}
              </button>
            ))}
          </div>
          {shapeMode === 'catchment' ? (
            <CatchmentPad t={t} locale={locale} aspect={aspect} relief={relief} state={catchment} onChangeArea={onBack} />
          ) : (
            <OutlinePad t={t} aspect={aspect} relief={relief} outline={outline} edge={edge}
              onChange={onChangeOutline} onEdgeChange={onChangeEdge} />
          )}
        </div>
      </DialogSection>
      <DialogSection n={2} title={t('panel.step.rivers')}>
        {riversWaitForOutlet
          ? <p className="hs-helper-text">{t('panel.river.afterOutlet')}</p>
          : <RiverInflowPanel t={t} locale={locale} state={rivers} />}
      </DialogSection>
      <DialogSection n={3} title={t('panel.step.detail')}>
        <div className="hs-opendata-controls">
          <label className="hs-opendata-coord-field">
            <span>{t('panel.openData.nameLabel')}</span>
            <input type="text" maxLength={80} className="hs-text-input" value={scenarioName} onChange={(e) => onChangeName(e.target.value)} />
          </label>
          <div className="hs-lidar-group">
            <span className="hs-group-label">{t('panel.lidar.gridSize')}</span>
            <div className="hs-grid-3 hs-grid-sizes" role="group" aria-label={t('panel.lidar.gridSize')}>
              {gridSizes.map((sz) => (
                <button key={sz} type="button" className={`hs-btn hs-btn-compact ${targetSize === sz ? 'hs-btn-active' : ''}`}
                  aria-pressed={targetSize === sz} onClick={() => onChangeGridSize(sz)}>
                  {sz}²{sz === suggested ? <span className="hs-grid-suggested">{t('panel.budget.suggested')}</span> : null}
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="hs-lidar-meta-row">
          <span>{t('panel.lidar.elevationRange', { min: Math.round(fetched.summary.minElevationM), max: Math.round(fetched.summary.maxElevationM) })}</span>
          {stagedPlan ? (
            <span className="hs-field-value">
              {t('panel.lidar.outputMeta', { nx: stagedPlan.nx, ny: stagedPlan.ny, dx: fmtNum(stagedPlan.dx, 1, locale) })}
            </span>
          ) : null}
        </div>
        {budget ? (
          <BudgetHints t={t} locale={locale} estimate={budget} device={device}
            suggestion={suggested !== targetSize ? { label: t('panel.budget.useGrid', { n: `${suggested}²` }), onApply: () => onChangeGridSize(suggested) } : null} />
        ) : null}
        {!stagedPlan ? (
          <div className="hs-banner hs-banner-err" role="alert"><span>{t('error.lidarGridTooCoarse')}</span></div>
        ) : null}
      </DialogSection>
      <DialogSection n={4} title={t('panel.openData.enrichTitle')}>
        <details className="hs-dlg-more">
          <summary>
            {t('panel.step.extras.summary')}{' '}
            <span>{extrasLoaded > 0 ? t('panel.step.extras.loaded', { n: extrasLoaded }) : t('panel.step.extras.none')}</span>
          </summary>
          <OpenDataEnrichmentPanel
            locale={locale} t={t} cellSizeM={stagedPlan ? stagedPlan.dx : null}
            osm={osm} osmInclude={osmInclude} osmLoading={osmLoading} osmError={osmError}
            meteoMode={meteoMode} meteoStartDate={meteoStartDate} meteoEndDate={meteoEndDate}
            meteo={meteo} meteoInclude={meteoInclude} meteoLoading={meteoLoading} meteoError={meteoError}
            onFetchOsm={onFetchOsm} onToggleOsmInclude={onToggleOsmInclude}
            onChangeMeteoMode={onChangeMeteoMode} onChangeMeteoDates={onChangeMeteoDates}
            onFetchMeteo={onFetchMeteo} onToggleMeteoInclude={onToggleMeteoInclude}
          >
            <OpenDataSoilPanel locale={locale} t={t} soil={soil} />
          </OpenDataEnrichmentPanel>
        </details>
      </DialogSection>
      <p className="hs-v2-note">
        {t('panel.openData.attribution')} · {t('panel.openData.tilesMeta', { tiles: fetched.tileCount, crs: fetched.summary.crs ?? 'WGS84' })}
      </p>
      <DialogActionBar reasonId="hs-opendata-load-why" reason={loadReason}>
        <button type="button" className="hs-btn hs-btn-compact" onClick={onBack}>{t('panel.openData.backBtn')}</button>
        <button type="button" className="hs-btn hs-btn-compact hs-btn-primary" data-tutorial-id="opendata-load"
          {...gatedButtonProps('hs-opendata-load-why', loadReason)} onClick={onConfirm}>
          {t('panel.openData.loadBtn')}
        </button>
      </DialogActionBar>
    </div>
  );
}
