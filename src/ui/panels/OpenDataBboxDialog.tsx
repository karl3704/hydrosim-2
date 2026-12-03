import { useEffect, useMemo, useRef, useState } from 'react';
import { type Locale, type Translator } from '../../i18n/i18n';
import { planResampleGrid, type LidarImportOptions, type RawDemGrid } from '../../io/lidarImport';
import {
  computeBboxMetrics,
  fetchOnlineDem,
  OPEN_DATA_REGION_PRESETS,
  OpenDataDemError,
  validateGeoBbox,
  type GeoBbox,
  type OpenDataDemFetchResult,
  type OpenDataDemSource,
  type OpenDataFetchProgress,
  type OpenDataRegionPreset,
} from '../../io/openData/demFetcher';
import { type BboxMapMode } from './BboxMapCanvas';
import { OpenDataMapStage, type OpenDataErrorKey } from './OpenDataMapStage';
import { OpenDataStagedPreview } from './OpenDataStagedPreview';

export interface OpenDataBboxDialogProps {
  readonly open: boolean;
  readonly locale: Locale;
  readonly t: Translator;
  readonly onClose: () => void;
  readonly onConfirmImport: (dem: RawDemGrid, options: LidarImportOptions) => void;
}

const GRID_SIZES = [128, 256, 512] as const;
const DEFAULT_PRESET: OpenDataRegionPreset = OPEN_DATA_REGION_PRESETS[0]!;

function zoomForBbox(bbox: GeoBbox): number {
  const m = computeBboxMetrics(bbox);
  const maxSpan = Math.max(m.widthM, m.heightM);
  if (maxSpan <= 1_800) return 14;
  if (maxSpan <= 4_500) return 13;
  if (maxSpan <= 10_000) return 12;
  return 11;
}

function errorKeyForOpenData(err: unknown): OpenDataErrorKey {
  if (err instanceof OpenDataDemError) {
    if (err.code === 'open_data_invalid_bbox') return 'error.openDataInvalidBbox';
    if (err.code === 'open_data_bbox_too_large') return 'error.openDataTooLarge';
    if (err.code === 'open_data_empty') return 'error.openDataEmpty';
    if (err.code === 'open_data_decode_error') return 'error.openDataDecode';
  }
  return 'error.openDataNetwork';
}

export function OpenDataBboxDialog(props: OpenDataBboxDialogProps) {
  const { open, locale, t, onClose, onConfirmImport } = props;
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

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

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
    } else if (!open && dialog.open) {
      abortRef.current?.abort();
      dialog.close();
    }
  }, [open]);

  const bboxCheck = useMemo(() => {
    try {
      return { metrics: validateGeoBbox(bbox), errorKey: null as OpenDataErrorKey | null };
    } catch (err) {
      return { metrics: computeBboxMetrics(bbox), errorKey: errorKeyForOpenData(err) };
    }
  }, [bbox]);

  const stagedPlan = useMemo(() => {
    if (!fetched) return null;
    try {
      return planResampleGrid(fetched.dem, { targetSize, resampleMode: 'bilinear' });
    } catch {
      return null;
    }
  }, [fetched, targetSize]);

  const applyPreset = (preset: OpenDataRegionPreset): void => {
    const m = computeBboxMetrics(preset.bbox);
    setBbox(preset.bbox);
    setCenter([m.centerLon, m.centerLat]);
    setZoom(zoomForBbox(preset.bbox));
    setScenarioName(preset.name[locale]);
    setFetched(null);
    setFetchError(null);
  };

  const updateCoord = (key: keyof GeoBbox, raw: string): void => {
    const num = Number(raw);
    if (!Number.isFinite(num)) return;
    setBbox((prev) => ({ ...prev, [key]: num }));
    setFetched(null);
    setFetchError(null);
  };

  const handleFetch = (): void => {
    if (bboxCheck.errorKey || fetching) return;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setFetching(true);
    setFetchError(null);
    setProgress({ completed: 0, total: 1 });
    void fetchOnlineDem({
      source, bbox, label: scenarioName.trim() || undefined,
      signal: ac.signal, onProgress: (p) => setProgress(p),
    })
      .then((res) => {
        if (!ac.signal.aborted) {
          setFetched(res);
          if (!scenarioName.trim()) setScenarioName(res.label);
        }
      })
      .catch((err: unknown) => { if (!ac.signal.aborted) setFetchError(t(errorKeyForOpenData(err))); })
      .finally(() => { if (abortRef.current === ac) abortRef.current = null; setFetching(false); });
  };

  const handleClose = (): void => {
    abortRef.current?.abort();
    setFetching(false);
    setFetched(null);
    setFetchError(null);
    onClose();
  };

  const handleConfirm = (): void => {
    if (!fetched || !stagedPlan) return;
    onConfirmImport(fetched.dem, {
      name: scenarioName.trim() || fetched.label,
      targetSize, resampleMode: 'bilinear', provenanceSource: 'open-data', idPrefix: 'opendata',
    });
    handleClose();
  };

  return (
    <dialog
      ref={dialogRef}
      className="hs-opendata-dialog"
      aria-labelledby="hs-opendata-title"
      onCancel={(ev) => { ev.preventDefault(); handleClose(); }}
      onClick={(ev) => { if (ev.target === dialogRef.current) handleClose(); }}
    >
      <div className="hs-opendata-sheet">
        <header className="hs-opendata-head">
          <div>
            <h2 id="hs-opendata-title" className="hs-opendata-title">{t('panel.openData.dialogTitle')}</h2>
            <p className="hs-helper-text">{t('panel.openData.dialogSubtitle')}</p>
          </div>
          <button type="button" className="hs-btn hs-btn-icon hs-btn-ghost" aria-label={t('action.dismiss')} onClick={handleClose}>×</button>
        </header>

        {fetched ? (
          <OpenDataStagedPreview
            locale={locale} t={t} fetched={fetched} stagedPlan={stagedPlan}
            scenarioName={scenarioName} targetSize={targetSize} gridSizes={GRID_SIZES}
            onChangeName={setScenarioName} onChangeGridSize={setTargetSize}
            onBack={() => setFetched(null)} onConfirm={handleConfirm}
          />
        ) : (
          <OpenDataMapStage
            locale={locale} t={t} bbox={bbox} metrics={bboxCheck.metrics}
            center={center} zoom={zoom} mapMode={mapMode} source={source}
            targetSize={targetSize} gridSizes={GRID_SIZES} scenarioName={scenarioName}
            fetching={fetching} progress={progress} bboxErrorKey={bboxCheck.errorKey}
            fetchError={fetchError} onApplyPreset={applyPreset} onChangeMapMode={setMapMode}
            onChangeView={(c, z) => { setCenter(c); setZoom(z); }}
            onFitSelection={() => { setCenter([bboxCheck.metrics.centerLon, bboxCheck.metrics.centerLat]); setZoom(zoomForBbox(bbox)); }}
            onChangeBbox={(next) => { setBbox(next); setFetchError(null); }}
            onUpdateCoord={updateCoord} onChangeSource={setSource} onChangeGridSize={setTargetSize}
            onChangeName={setScenarioName} onClose={handleClose} onFetch={handleFetch}
          />
        )}
      </div>
    </dialog>
  );
}
