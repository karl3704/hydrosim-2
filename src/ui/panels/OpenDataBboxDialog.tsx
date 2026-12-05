import { useEffect, useMemo, useRef, useState } from 'react';
import { type Locale, type Translator } from '../../i18n/i18n';
import { planResampleGrid, type LidarImportOptions, type RawDemGrid } from '../../io/lidarImport';
import {
  computeBboxMetrics,
  createOpenDataPostProcessor,
  fetchOnlineDem,
  fetchOpenMeteoHyetograph,
  fetchMapFeatures,
  OPEN_DATA_HISTORICAL_STORM_HINTS,
  OPEN_DATA_REGION_PRESETS,
  validateGeoBbox,
  type GeoBbox,
  type OpenDataDemFetchResult,
  type OpenDataDemSource,
  type OpenDataFetchProgress,
  type OpenDataRegionPreset,
  type OpenMeteoMode,
  type OpenMeteoResult,
  type OsmFeatureCollection,
} from '../../io/openData/demFetcher';
import { type BboxMapMode } from './BboxMapCanvas';
import { OpenDataMapStage, type OpenDataErrorKey } from './OpenDataMapStage';
import { OpenDataStagedPreview, type OpenDataShapeMode } from './OpenDataStagedPreview';
import { errorKeyForOpenData, zoomForBbox } from './openDataDialogHelpers';
import { useOpenDataCatchment } from './useOpenDataCatchment';
import { useOpenDataShape } from './useOpenDataShape';
import { useOpenDataSoil } from './useOpenDataSoil';
import { useRiverInflow } from './useRiverInflow';
import { DEFAULT_LIDAR_STORM } from '../../io/lidarScenario';
import { emitOpenDataTutorialStage } from '../tutorial/tutorialUiEvents';

export interface OpenDataBboxDialogProps {
  readonly open: boolean;
  readonly locale: Locale;
  readonly t: Translator;
  readonly onClose: () => void;
  readonly onConfirmImport: (dem: RawDemGrid, options: LidarImportOptions) => void;
  /** Shape step to start in once the terrain is loaded (the Map tab's "Catchment of a stream" row opens 'catchment'). */
  readonly initialShapeMode?: OpenDataShapeMode;
}

const GRID_SIZES = [128, 256, 512, 1024] as const;
const DEFAULT_PRESET: OpenDataRegionPreset = OPEN_DATA_REGION_PRESETS[0]!;
const DEFAULT_STORM_HINT = OPEN_DATA_HISTORICAL_STORM_HINTS[DEFAULT_PRESET.id] ?? { startDate: '2021-07-14', endDate: '2021-07-15' };

export function OpenDataBboxDialog(props: OpenDataBboxDialogProps) {
  const { open, locale, t, onClose, onConfirmImport, initialShapeMode = 'shape' } = props;
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const osmAbortRef = useRef<AbortController | null>(null);
  const meteoAbortRef = useRef<AbortController | null>(null);

  const [bbox, setBbox] = useState<GeoBbox>(DEFAULT_PRESET.bbox);
  const [center, setCenter] = useState<readonly [number, number]>(() => {
    const m = computeBboxMetrics(DEFAULT_PRESET.bbox);
    return [m.centerLon, m.centerLat];
  });
  const [zoom, setZoom] = useState<number>(() => zoomForBbox(DEFAULT_PRESET.bbox));
  const [mapMode, setMapMode] = useState<BboxMapMode>('pan');
  const [source, setSource] = useState<OpenDataDemSource>('terrarium');
  const [targetSize, setTargetSize] = useState<number>(DEFAULT_PRESET.defaultGridSize);
  const [scenarioName, setScenarioName] = useState<string>(DEFAULT_PRESET.name[locale]);
  const [fetching, setFetching] = useState<boolean>(false);
  const [progress, setProgress] = useState<OpenDataFetchProgress>({ completed: 0, total: 1 });
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [fetched, setFetched] = useState<OpenDataDemFetchResult | null>(null);

  const [osm, setOsm] = useState<OsmFeatureCollection | null>(null);
  const [osmInclude, setOsmInclude] = useState<boolean>(true);
  const [osmLoading, setOsmLoading] = useState<boolean>(false);
  const [osmError, setOsmError] = useState<string | null>(null);

  const [meteoMode, setMeteoMode] = useState<OpenMeteoMode>('forecast');
  const [meteoStartDate, setMeteoStartDate] = useState<string>(DEFAULT_STORM_HINT.startDate);
  const [meteoEndDate, setMeteoEndDate] = useState<string>(DEFAULT_STORM_HINT.endDate);
  const [meteo, setMeteo] = useState<OpenMeteoResult | null>(null);
  const [meteoInclude, setMeteoInclude] = useState<boolean>(true);
  const [meteoLoading, setMeteoLoading] = useState<boolean>(false);
  const [meteoError, setMeteoError] = useState<string | null>(null);
  const soilCenter = useMemo(() => (fetched ? { lat: fetched.metrics.centerLat, lon: fetched.metrics.centerLon } : null), [fetched]);
  const soil = useOpenDataSoil(soilCenter);
  const shapeState = useOpenDataShape();
  const [shapeMode, setShapeMode] = useState<OpenDataShapeMode>(initialShapeMode);
  useEffect(() => { if (open) setShapeMode(initialShapeMode); }, [open, initialShapeMode]);

  const resetEnrichment = (): void => {
    osmAbortRef.current?.abort();
    meteoAbortRef.current?.abort();
    setOsm(null); setOsmInclude(true); setOsmLoading(false); setOsmError(null);
    setMeteo(null); setMeteoInclude(true); setMeteoLoading(false); setMeteoError(null);
    soil.reset(null);
  };

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
    } else if (!open && dialog.open) {
      abortRef.current?.abort(); osmAbortRef.current?.abort(); meteoAbortRef.current?.abort();
      dialog.close();
    }
  }, [open]);
  // Tutorial module 6 follows the dialog's stages (no-op when no tutorial runs).
  useEffect(() => { if (open) emitOpenDataTutorialStage('dialog_open'); }, [open]);
  useEffect(() => { if (fetched) emitOpenDataTutorialStage('terrain_ready'); }, [fetched]);

  const bboxCheck = useMemo(() => {
    try { return { metrics: validateGeoBbox(bbox), errorKey: null as OpenDataErrorKey | null }; }
    catch (err) { return { metrics: computeBboxMetrics(bbox), errorKey: errorKeyForOpenData(err) }; }
  }, [bbox]);

  const stagedPlan = useMemo(() => {
    if (!fetched) return null;
    try { return planResampleGrid(fetched.dem, { targetSize, resampleMode: 'bilinear' }); }
    catch { return null; }
  }, [fetched, targetSize]);
  const catchment = useOpenDataCatchment(fetched, stagedPlan, targetSize, shapeMode === 'catchment');
  const inCatchment = shapeMode === 'catchment';
  useEffect(() => { if (catchment.mask) emitOpenDataTutorialStage('outlet_picked'); }, [catchment.mask]);
  const rivers = useRiverInflow({
    fetched, plan: stagedPlan, flow: catchment.flow, mask: inCatchment ? catchment.mask : null,
    catchmentMainExit: inCatchment ? (catchment.outlet?.mainExit ?? null) : null,
    storm: meteoInclude && meteo ? meteo.hyetograph : DEFAULT_LIDAR_STORM,
  });

  const applyPreset = (preset: OpenDataRegionPreset): void => {
    const m = computeBboxMetrics(preset.bbox);
    const hint = OPEN_DATA_HISTORICAL_STORM_HINTS[preset.id];
    setBbox(preset.bbox); setCenter([m.centerLon, m.centerLat]); setZoom(zoomForBbox(preset.bbox));
    setScenarioName(preset.name[locale]); setFetched(null); setFetchError(null); shapeState.reset();
    if (hint) { setMeteoStartDate(hint.startDate); setMeteoEndDate(hint.endDate); }
    resetEnrichment();
  };

  const updateCoord = (key: keyof GeoBbox, raw: string): void => {
    const num = Number(raw); if (!Number.isFinite(num)) return;
    setBbox((prev) => ({ ...prev, [key]: num })); setFetched(null); setFetchError(null); resetEnrichment(); shapeState.reset();
  };

  const handleFetch = (): void => {
    if (bboxCheck.errorKey || fetching) return;
    abortRef.current?.abort(); resetEnrichment();
    const ac = new AbortController(); abortRef.current = ac;
    setFetching(true); setFetchError(null); setProgress({ completed: 0, total: 1 });
    void fetchOnlineDem({ source, bbox, label: scenarioName.trim() || undefined, signal: ac.signal, onProgress: setProgress })
      .then((res) => { if (!ac.signal.aborted) { setFetched(res); soil.reset(res.summary); if (!scenarioName.trim()) setScenarioName(res.label); } })
      .catch((err: unknown) => { if (!ac.signal.aborted) setFetchError(t(errorKeyForOpenData(err))); })
      .finally(() => { if (abortRef.current === ac) abortRef.current = null; setFetching(false); });
  };

  const handleFetchOsm = (): void => {
    if (!fetched || osmLoading) return;
    osmAbortRef.current?.abort();
    const ac = new AbortController(); osmAbortRef.current = ac; setOsmLoading(true); setOsmError(null);
    void fetchMapFeatures(fetched.bbox, { signal: ac.signal, onTiles: (early) => { if (!ac.signal.aborted) { setOsm(early); setOsmInclude(true); } } })
      .then((res) => { if (!ac.signal.aborted) { setOsm(res); setOsmInclude(true); } })
      .catch(() => { if (!ac.signal.aborted) setOsmError(t('error.openDataOsmFailed')); })
      .finally(() => { if (osmAbortRef.current === ac) osmAbortRef.current = null; setOsmLoading(false); });
  };

  const handleFetchMeteo = (): void => {
    if (!fetched || meteoLoading) return;
    meteoAbortRef.current?.abort();
    const ac = new AbortController(); meteoAbortRef.current = ac; setMeteoLoading(true); setMeteoError(null);
    void fetchOpenMeteoHyetograph({
      latitude: fetched.metrics.centerLat, longitude: fetched.metrics.centerLon, mode: meteoMode,
      forecastDays: 2, startDate: meteoStartDate, endDate: meteoEndDate, signal: ac.signal,
    })
      .then((res) => { if (!ac.signal.aborted) { setMeteo(res); setMeteoInclude(true); } })
      .catch(() => { if (!ac.signal.aborted) setMeteoError(t('error.openDataMeteoFailed')); })
      .finally(() => { if (meteoAbortRef.current === ac) meteoAbortRef.current = null; setMeteoLoading(false); });
  };

  const handleClose = (): void => { abortRef.current?.abort(); resetEnrichment(); setFetching(false); setFetched(null); setFetchError(null); onClose(); };

  const handleConfirm = (): void => {
    if (!fetched || !stagedPlan) return;
    const enrich = createOpenDataPostProcessor(fetched.dem, fetched.bbox, {
      osm: osmInclude ? osm : null, meteo: meteoInclude ? meteo : null,
      soil: soil.enrichment, soilManuallyEdited: soil.manuallyEdited, demSource: fetched.source,
    });
    const shaped = inCatchment
      ? catchment.wrap((sc, plan) => (enrich ? enrich(sc, plan) : sc)) : shapeState.wrap(enrich, fetched);
    const postProcessScenario = rivers.wrap(shaped);
    onConfirmImport(fetched.dem, {
      name: scenarioName.trim() || fetched.label, targetSize, resampleMode: 'bilinear',
      provenanceSource: 'open-data', idPrefix: 'opendata', postProcessScenario,
    });
    handleClose();
    emitOpenDataTutorialStage('imported');
  };

  return (
    <dialog ref={dialogRef} className="hs-opendata-dialog" aria-labelledby="hs-opendata-title"
      onCancel={(ev) => { ev.preventDefault(); handleClose(); }}
      onClick={(ev) => { if (ev.target === dialogRef.current) handleClose(); }}>
      <div className="hs-opendata-sheet">
        <header className="hs-opendata-head">
          <div>
            <h2 id="hs-opendata-title" className="hs-opendata-title">{t(shapeMode === 'catchment' ? 'panel.catchment.dialogTitle' : 'panel.openData.dialogTitle')}</h2>
            {fetched ? null : <p className="hs-helper-text">{t(shapeMode === 'catchment' ? 'panel.catchment.dialogIntro' : 'panel.openData.dialogSubtitle')}</p>}
          </div>
          <button type="button" className="hs-btn hs-btn-icon hs-btn-ghost" aria-label={t('action.dismiss')} onClick={handleClose}>×</button>
        </header>

        {fetched ? (
          <OpenDataStagedPreview
            locale={locale} t={t} fetched={fetched} stagedPlan={stagedPlan}
            scenarioName={scenarioName} targetSize={targetSize} gridSizes={GRID_SIZES}
            osm={osm} osmInclude={osmInclude} osmLoading={osmLoading} osmError={osmError}
            meteoMode={meteoMode} meteoStartDate={meteoStartDate} meteoEndDate={meteoEndDate}
            meteo={meteo} meteoInclude={meteoInclude} meteoLoading={meteoLoading} meteoError={meteoError} soil={soil.state}
            onChangeName={setScenarioName} onChangeGridSize={setTargetSize}
            onFetchOsm={handleFetchOsm} onToggleOsmInclude={setOsmInclude}
            onChangeMeteoMode={(m) => { setMeteoMode(m); setMeteoError(null); }}
            onChangeMeteoDates={(s, e) => { setMeteoStartDate(s); setMeteoEndDate(e); setMeteoError(null); }}
            onFetchMeteo={handleFetchMeteo} onToggleMeteoInclude={setMeteoInclude}
            onBack={() => { resetEnrichment(); setFetched(null); }} onConfirm={handleConfirm}
            outline={shapeState.outlineFor(fetched, stagedPlan)} edge={shapeState.edge}
            onChangeOutline={shapeState.setOutline} onChangeEdge={shapeState.setEdge}
            shapeMode={shapeMode} onChangeShapeMode={setShapeMode} catchment={catchment} rivers={rivers}
          />
        ) : open ? (
          // Mounted only while open: no OSM base-map tiles are requested for the hidden dialog.
          <OpenDataMapStage
            locale={locale} t={t} bbox={bbox} metrics={bboxCheck.metrics} center={center} zoom={zoom}
            mapMode={mapMode} source={source} targetSize={targetSize} gridSizes={GRID_SIZES}
            scenarioName={scenarioName} fetching={fetching} progress={progress} catchmentMode={shapeMode === 'catchment'}
            bboxErrorKey={bboxCheck.errorKey} fetchError={fetchError} onApplyPreset={applyPreset}
            onChangeMapMode={setMapMode} onChangeView={(c, z) => { setCenter(c); setZoom(z); }}
            onFitSelection={() => { setCenter([bboxCheck.metrics.centerLon, bboxCheck.metrics.centerLat]); setZoom(zoomForBbox(bbox)); }}
            onChangeBbox={(next) => { setBbox(next); setFetchError(null); if (mapMode !== 'shape') shapeState.reset(); }}
            shape={shapeState.shape} onChangeShape={shapeState.setShape} onUpdateCoord={updateCoord}
            onChangeSource={setSource} onChangeGridSize={setTargetSize} onChangeName={setScenarioName}
            onClose={handleClose} onFetch={handleFetch}
          />
        ) : null}
      </div>
    </dialog>
  );
}
