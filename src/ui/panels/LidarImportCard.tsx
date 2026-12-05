import { gatedButtonProps } from '../DisabledReason';
import { useMemo, useState } from 'react';
import { type Locale, type Translator } from '../../i18n/i18n';
import {
  planResampleGrid,
  type LidarCropRect,
  type LidarImportOptions,
  type LidarResampleMode,
  type RawDemGrid,
  type RawDemSummary,
} from '../../io/lidarImport';
import { DialogActionBar, DialogSection } from './DialogParts';
import { LidarPreviewCanvas } from './LidarPreviewCanvas';

export interface StagedLidarDem {
  readonly filename: string;
  readonly dem: RawDemGrid;
  readonly summary: RawDemSummary;
}

export interface LidarImportCardProps {
  readonly locale: Locale;
  readonly t: Translator;
  readonly staged: StagedLidarDem;
  readonly onConfirmImport: (dem: RawDemGrid, options: LidarImportOptions) => void;
  readonly onCancel: () => void;
}

const TARGET_SIZE_OPTIONS = [128, 256, 512] as const;

function formatNum(value: number, digits: number, locale: Locale): string {
  const s = value.toFixed(digits);
  return locale === 'de' ? s.replace('.', ',') : s;
}

function buildCropRect(spanPct: number, centerXPct: number, centerYPct: number): LidarCropRect {
  const span = Math.max(0.2, Math.min(1, spanPct / 100));
  const half = span * 0.5;
  const cx = Math.max(half, Math.min(1 - half, centerXPct / 100));
  const cy = Math.max(half, Math.min(1 - half, centerYPct / 100));
  return { xMin: cx - half, xMax: cx + half, yMin: cy - half, yMax: cy + half };
}

export function LidarImportCard(props: LidarImportCardProps) {
  const { locale, t, staged, onConfirmImport, onCancel } = props;
  const [targetSize, setTargetSize] = useState<number>(256);
  const [spanPct, setSpanPct] = useState<number>(100);
  const [centerXPct, setCenterXPct] = useState<number>(50);
  const [centerYPct, setCenterYPct] = useState<number>(50);
  const [resampleMode, setResampleMode] = useState<LidarResampleMode>('average');

  const crop = useMemo(() => buildCropRect(spanPct, centerXPct, centerYPct), [spanPct, centerXPct, centerYPct]);

  const planResult = useMemo(() => {
    try {
      return {
        plan: planResampleGrid(staged.dem, { targetSize, crop, resampleMode }),
        error: null as string | null,
      };
    } catch (err) {
      return { plan: null, error: err instanceof Error ? err.message : String(err) };
    }
  }, [staged.dem, targetSize, crop, resampleMode]);

  const isCropped = spanPct < 100;
  const { summary } = staged;

  const handleConfirm = (): void => {
    if (!planResult.plan) return;
    onConfirmImport(staged.dem, {
      filename: staged.filename,
      targetSize,
      crop,
      resampleMode,
    });
  };

  return (
    <div className="hs-lidar-card" role="region" aria-label={t('panel.lidar.title')}>
      <div className="hs-lidar-head">
        <div className="hs-lidar-title-wrap">
          <strong className="hs-lidar-filename" title={staged.filename}>{staged.filename}</strong>
          <span className="hs-preset-meta">
            {summary.width}×{summary.height} px · {formatNum(summary.cellSizeX, 1, locale)} m
            {summary.crs ? ` · ${summary.crs}` : ''}
          </span>
        </div>
        <button
          type="button"
          className="hs-btn hs-btn-icon hs-btn-ghost"
          aria-label={t('action.cancel')}
          onClick={onCancel}
        >
          ×
        </button>
      </div>

      <LidarPreviewCanvas
        dem={staged.dem}
        minElevationM={summary.minElevationM}
        maxElevationM={summary.maxElevationM}
        sourceCropPx={planResult.plan?.sourceCropPx ?? [0, 0, staged.dem.width, staged.dem.height]}
        ariaLabel={t('panel.lidar.previewAria')}
      />

      <div className="hs-lidar-meta-row">
        <span>
          {t('panel.lidar.elevationRange', {
            min: Math.round(summary.minElevationM),
            max: Math.round(summary.maxElevationM),
          })}
        </span>
        {planResult.plan ? (
          <span className="hs-field-value">
            {t('panel.lidar.outputMeta', {
              nx: planResult.plan.nx,
              ny: planResult.plan.ny,
              dx: formatNum(planResult.plan.dx, 1, locale),
            })}
          </span>
        ) : null}
      </div>

      <DialogSection n="a" title={t('step.file.detail')}>
        <span className="hs-group-label">{t('panel.lidar.gridSize')}</span>
        <div className="hs-grid-3" role="group" aria-label={t('panel.lidar.gridSize')}>
          {TARGET_SIZE_OPTIONS.map((sz) => (
            <button
              key={sz}
              type="button"
              className={`hs-btn hs-btn-compact ${targetSize === sz ? 'hs-btn-active' : ''}`}
              aria-pressed={targetSize === sz}
              onClick={() => setTargetSize(sz)}
            >
              {sz}²
            </button>
          ))}
        </div>
      </DialogSection>

      <DialogSection n="b" title={t('step.file.area')}>
      <details className="hs-details hs-details-nested">
        <summary className="hs-details-summary">
          <span>{t('panel.lidar.cropTitle')}</span>
          <span className="hs-preset-meta">
            {isCropped ? `${spanPct}%` : t('panel.lidar.cropFull')}
          </span>
        </summary>
        <div className="hs-details-body">
          <label className="hs-slider-field">
            <span className="hs-field-row">
              <span>{t('panel.lidar.cropZoom')}</span>
              <span className="hs-field-value">{spanPct}%</span>
            </span>
            <input
              type="range"
              min={25}
              max={100}
              step={5}
              value={spanPct}
              onChange={(e) => setSpanPct(Number(e.target.value))}
            />
          </label>
          {isCropped ? (
            <>
              <label className="hs-slider-field">
                <span className="hs-field-row">
                  <span>{t('panel.lidar.cropPanX')}</span>
                  <span className="hs-field-value">{centerXPct}%</span>
                </span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={2}
                  value={centerXPct}
                  onChange={(e) => setCenterXPct(Number(e.target.value))}
                />
              </label>
              <label className="hs-slider-field">
                <span className="hs-field-row">
                  <span>{t('panel.lidar.cropPanY')}</span>
                  <span className="hs-field-value">{centerYPct}%</span>
                </span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={2}
                  value={centerYPct}
                  onChange={(e) => setCenterYPct(Number(e.target.value))}
                />
              </label>
            </>
          ) : null}

          <div className="hs-lidar-group">
            <span className="hs-group-label">{t('panel.lidar.resampleLabel')}</span>
            <div className="hs-grid-2" role="group" aria-label={t('panel.lidar.resampleLabel')}>
              {(['average', 'bilinear'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className={`hs-btn hs-btn-compact ${resampleMode === mode ? 'hs-btn-active' : ''}`}
                  aria-pressed={resampleMode === mode}
                  onClick={() => setResampleMode(mode)}
                >
                  {t(`panel.lidar.resample.${mode}`)}
                </button>
              ))}
            </div>
          </div>

          {isCropped ? (
            <button
              type="button"
              className="hs-btn hs-btn-compact hs-btn-ghost"
              onClick={() => { setSpanPct(100); setCenterXPct(50); setCenterYPct(50); }}
            >
              {t('panel.lidar.cropReset')}
            </button>
          ) : null}
        </div>
      </details>
      </DialogSection>

      {planResult.error ? (
        <div className="hs-banner hs-banner-err" role="alert">
          <span>{t('error.lidarGridTooCoarse')}</span>
        </div>
      ) : null}

      <DialogActionBar sidebar reasonId="hs-lidar-import-why" reason={planResult.plan ? null : t('why.importGrid')}>
        <button
          type="button"
          className="hs-btn hs-btn-compact hs-btn-primary"
          {...gatedButtonProps('hs-lidar-import-why', planResult.plan ? null : t('why.importGrid'))}
          onClick={handleConfirm}
        >
          {t('panel.lidar.importBtn')}
        </button>
        <button type="button" className="hs-btn hs-btn-compact" onClick={onCancel}>
          {t('action.cancel')}
        </button>
      </DialogActionBar>
    </div>
  );
}
