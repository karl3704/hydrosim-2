import { useState } from 'react';
import { type TelemetrySnapshot } from '../../core/engine/multiRateScheduler';
import { type GaugeStationSpec } from '../../core/hydro/gauges';
import { type DefenceKind } from '../../core/v2/defences';
import { type Locale, type Translator } from '../../i18n/i18n';
import { type V2TelemetrySnapshot } from '../../worker/protocol';
import { Hydrograph } from '../charts/Hydrograph';
import { type HydrographBufferState } from '../charts/hydrographSeries';
import { type EditorToolId } from '../editor/editorTypes';
import { formatDischarge, formatRainRate, formatSimTime } from '../formatters';
import { ChevronIcon, PlayIcon, SlidersIcon, ToolIcon } from '../icons';
import { type ControllerNotice, type GaugePeakRecord } from '../simControllerState';
import { DiagnosticsDrawer } from './DiagnosticsDrawer';

export interface TelemetryHudProps {
  readonly locale: Locale;
  readonly t: Translator;
  readonly loading: boolean;
  readonly running: boolean;
  readonly telemetry: TelemetrySnapshot | null;
  readonly v2: V2TelemetrySnapshot | null;
  readonly gaugeSpecs: readonly GaugeStationSpec[];
  readonly gaugePeaks: Readonly<Record<string, GaugePeakRecord>>;
  readonly hydrograph: HydrographBufferState;
  readonly hoveredCell: readonly [number, number] | null;
  readonly curtainExaggeration: number;
  readonly activeEditorTool: EditorToolId;
  readonly gaugePendingStart: readonly [number, number] | null;
  readonly defencePendingStart: readonly [number, number] | null;
  readonly defenceKind: DefenceKind;
  readonly barrierErase: boolean;
  readonly notice: ControllerNotice | null;
  readonly showStartHint: boolean;
  readonly hasDefencesOnMap: boolean;
  readonly forceExpandHydrograph?: boolean;
  readonly onExitEditorTool: () => void;
  readonly onDismissNotice: () => void;
  readonly onDismissStartHint: () => void;
  readonly onQuickStart: () => void;
}

function formatNoticeMessage(notice: ControllerNotice, locale: Locale, t: Translator): string {
  const localizedName = notice.localizedName ? notice.localizedName[locale] : notice.detail;
  const localizedSizeKb = notice.sizeKb
    ? (locale === 'de' ? notice.sizeKb.replace('.', ',') : notice.sizeKb)
    : '0';
  const localizedDxM = notice.dxM
    ? (locale === 'de' ? notice.dxM.replace('.', ',') : notice.dxM)
    : '1';
  switch (notice.code) {
    case 'imported':
      return t('panel.io.imported', { name: localizedName });
    case 'lidar_imported':
      return t('panel.lidar.imported', {
        name: localizedName,
        grid: notice.gridLabel ?? '',
        dx: localizedDxM,
      });
    case 'exported':
      return t('panel.io.exported', { name: localizedName, sizeKb: localizedSizeKb });
    case 'import_not_json':
      return t('error.importNotJson');
    case 'import_schema':
      return t('error.importSchema');
    case 'import_error':
      return t('error.importSchema');
    case 'lidar_unsupported':
      return t('error.lidarUnsupported');
    case 'lidar_empty':
      return t('error.lidarEmpty');
    case 'lidar_parse_error':
      return t('error.lidarParse');
    case 'export_error':
      return t('panel.io.exportError', { reason: t('error.editorGeneric') });
    case 'building_overlap':
      return t('error.buildingOverlap', { id: notice.buildingId ?? '' });
    case 'off_map_click':
      return t('error.offMapClick');
    case 'worker_error':
      return t('error.workerGeneric');
    case 'editor_error':
      return t('error.editorGeneric');
    case 'hyetograph_error':
      return t('storm.errorPrefix', { reason: t('error.editorGeneric') });
  }
}

function getActiveToolPromptText(
  t: Translator,
  tool: EditorToolId,
  gaugePendingStart: readonly [number, number] | null,
  defencePendingStart: readonly [number, number] | null,
  defenceKind: DefenceKind,
  barrierErase: boolean,
): string {
  if (tool === 'place_gauge') {
    return gaugePendingStart
      ? t('editor.gauge.pickSecond', { x: gaugePendingStart[0], y: gaugePendingStart[1] })
      : t('editor.gauge.pickFirst');
  }
  if (tool === 'place_defence') {
    if (defenceKind === 'retention_basin' || defenceKind === 'afforestation') {
      return t('editor.guide.place_defence_area');
    }
    return defencePendingStart
      ? t('editor.defence.pickSecond', { x: defencePendingStart[0], y: defencePendingStart[1] })
      : t('editor.defence.pickFirst');
  }
  if (tool === 'draw_barrier' && barrierErase) {
    return t('editor.guide.draw_barrier_erase');
  }
  return t(`editor.guide.${tool}`);
}

export function TelemetryHud(props: TelemetryHudProps) {
  const {
    locale, t, loading, running, telemetry, v2, gaugeSpecs, gaugePeaks, hydrograph,
    hoveredCell, curtainExaggeration, activeEditorTool, gaugePendingStart, defencePendingStart,
    defenceKind, barrierErase, notice, showStartHint, hasDefencesOnMap, forceExpandHydrograph,
    onExitEditorTool, onDismissNotice, onDismissStartHint, onQuickStart,
  } = props;

  const [detailsOpen, setDetailsOpen] = useState(false);

  const statusText = loading
    ? t('sim.status.loading')
    : running
      ? t('sim.status.running')
      : t('sim.status.idle');

  const dotClass = loading ? 'is-loading' : running ? 'is-running' : '';

  return (
    <div className="hs-hud-layer" aria-live="polite">
      <div className="hs-hud-top">
        <div className="hs-hud-top-left">
          <div className="hs-float-card hs-readout-bar">
            <span
              className={`hs-status-dot ${dotClass}`}
              title={statusText}
              aria-label={statusText}
              role="status"
            />
            <div className="hs-metric">
              <span className="hs-metric-label">{t('hud.simClock')}</span>
              <span className="hs-metric-value">{formatSimTime(telemetry?.simTimeSec ?? 0)}</span>
            </div>
            <div className="hs-metric" data-tutorial-id="hud-rain">
              <span className="hs-metric-label">{t('hud.rainfall')}</span>
              <span className="hs-metric-value">{formatRainRate(telemetry?.rainMmPerHr ?? 0, locale)}</span>
            </div>
            <div className="hs-metric">
              <span className="hs-metric-label">{t('hud.outflow')}</span>
              <span className="hs-metric-value">{formatDischarge(telemetry?.totalOutflowM3s ?? 0, locale)}</span>
            </div>

            <span className="hs-divider-v" aria-hidden="true" />

            <button
              type="button"
              className={`hs-btn hs-btn-compact ${detailsOpen ? 'hs-btn-active' : 'hs-btn-ghost'}`}
              aria-expanded={detailsOpen}
              aria-controls="hs-diagnostics-drawer"
              onClick={() => setDetailsOpen((open) => !open)}
              title={detailsOpen ? t('hud.detailsClose') : t('hud.detailsToggle')}
            >
              <SlidersIcon size={13} />
              <span>{t('hud.detailsToggle')}</span>
              <ChevronIcon size={13} open={detailsOpen} />
            </button>
          </div>

          {showStartHint && !loading && !running ? (
            <div className="hs-float-card hs-start-hint" role="status">
              <button type="button" className="hs-btn hs-btn-compact hs-btn-primary" onClick={onQuickStart}>
                <PlayIcon size={12} />
                <span>{t('sim.play')}</span>
              </button>
              <span>{t('sim.startHint')}</span>
              <button
                type="button"
                className="hs-btn hs-btn-icon hs-btn-ghost"
                aria-label={t('action.dismiss')}
                onClick={onDismissStartHint}
              >
                ×
              </button>
            </div>
          ) : null}

          {detailsOpen ? (
            <DiagnosticsDrawer
              locale={locale}
              t={t}
              telemetry={telemetry}
              v2={v2}
              gaugeSpecs={gaugeSpecs}
              gaugePeaks={gaugePeaks}
              hoveredCell={hoveredCell}
              curtainExaggeration={curtainExaggeration}
            />
          ) : null}
        </div>

        <div className="hs-hud-top-left">
          {activeEditorTool !== 'navigate' ? (
            <div className="hs-float-card hs-tool-prompt">
              <ToolIcon tool={activeEditorTool} size={16} />
              <div className="hs-tool-prompt-copy">
                <strong>{t(`editor.tool.${activeEditorTool}`)}</strong>
                <span>
                  {getActiveToolPromptText(
                    t, activeEditorTool, gaugePendingStart, defencePendingStart, defenceKind, barrierErase,
                  )}
                </span>
              </div>
              <button
                type="button"
                className="hs-btn hs-btn-compact hs-btn-active"
                onClick={onExitEditorTool}
              >
                {t('editor.exitTool')}
              </button>
            </div>
          ) : null}

          {notice ? (
            <div
              className={`hs-banner ${notice.kind === 'error' ? 'hs-banner-err' : 'hs-banner-info'}`}
              role={notice.kind === 'error' ? 'alert' : 'status'}
            >
              <span>{formatNoticeMessage(notice, locale, t)}</span>
              <button type="button" className="hs-btn hs-btn-compact" onClick={onDismissNotice}>
                {t('action.dismiss')}
              </button>
            </div>
          ) : null}
        </div>
      </div>

      <div className="hs-hud-bottom">
        <Hydrograph
          locale={locale} t={t} buffer={hydrograph} gaugeSpecs={gaugeSpecs}
          forceExpanded={forceExpandHydrograph}
        />
        {hasDefencesOnMap ? (
          <div className="hs-float-card hs-map-legend" aria-label={t('legend.title')}>
            <span className="hs-legend-title">
              {t('legend.title')}
            </span>
            <div className="hs-legend-items">
              <span className="hs-legend-item">
                <span className="hs-legend-swatch hs-swatch-levee" />
                {t('legend.levee')}
              </span>
              <span className="hs-legend-item">
                <span className="hs-legend-swatch hs-swatch-wall" />
                {t('legend.floodwall')}
              </span>
              <span className="hs-legend-item">
                <span className="hs-legend-swatch hs-swatch-mobile" />
                {t('legend.mobile')}
              </span>
              <span className="hs-legend-item">
                <span className="hs-legend-swatch hs-swatch-sill" />
                {t('legend.spillwaySill')}
              </span>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
