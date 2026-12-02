import { type TelemetrySnapshot } from '../../core/engine/multiRateScheduler';
import { type GaugeStationSpec } from '../../core/hydro/gauges';
import { formatGaugeLabel, type Locale, type Translator } from '../../i18n/i18n';
import {
  formatDepthM,
  formatDischarge,
  formatDtSec,
  formatRainRate,
  formatScientific,
  formatSimTime,
  formatVolumeM3,
  isMassErrorHealthy,
} from '../formatters';
import { type EditorToolId } from '../editor/editorTypes';
import { Hydrograph } from '../charts/Hydrograph';
import { type HydrographBufferState } from '../charts/hydrographSeries';
import { type ControllerNotice, type GaugePeakRecord } from '../simControllerState';

export interface TelemetryHudProps {
  readonly locale: Locale;
  readonly t: Translator;
  readonly loading: boolean;
  readonly running: boolean;
  readonly speedMultiplier: number;
  readonly telemetry: TelemetrySnapshot | null;
  readonly gaugeSpecs: readonly GaugeStationSpec[];
  readonly gaugePeaks: Readonly<Record<string, GaugePeakRecord>>;
  readonly hydrograph: HydrographBufferState;
  readonly hoveredCell: readonly [number, number] | null;
  readonly curtainExaggeration: number;
  readonly activeEditorTool: EditorToolId;
  readonly notice: ControllerNotice | null;
  readonly onExitEditorTool: () => void;
  readonly onDismissNotice: () => void;
}

function formatNoticeMessage(notice: ControllerNotice, locale: Locale, t: Translator): string {
  const localizedName = notice.localizedName ? notice.localizedName[locale] : notice.detail;
  switch (notice.code) {
    case 'imported':
      return t('panel.io.imported', { name: localizedName });
    case 'exported':
      return t('panel.io.exported', { name: localizedName, sizeKb: notice.sizeKb ?? '0' });
    case 'import_error':
      return t('panel.io.importError', { reason: notice.detail });
    case 'export_error':
      return t('panel.io.exportError', { reason: notice.detail });
    case 'worker_error':
      return t('error.workerPrefix', { reason: notice.detail });
    case 'editor_error':
      return t('editor.errorPrefix', { reason: notice.detail });
    case 'hyetograph_error':
      return t('storm.errorPrefix', { reason: notice.detail });
  }
}

export function TelemetryHud(props: TelemetryHudProps) {
  const {
    locale,
    t,
    loading,
    running,
    speedMultiplier,
    telemetry,
    gaugeSpecs,
    gaugePeaks,
    hydrograph,
    hoveredCell,
    curtainExaggeration,
    activeEditorTool,
    notice,
    onExitEditorTool,
    onDismissNotice,
  } = props;

  const statusText = loading
    ? t('sim.status.loading')
    : running
      ? t('sim.status.running')
      : t('sim.status.idle');

  const mass = telemetry?.massBalance ?? null;
  const massHealthy = mass ? isMassErrorHealthy(mass.relativeError) : true;
  const gaugeById = new Map(telemetry?.gauges.map((g) => [g.id, g]) ?? []);

  return (
    <div className="hs-hud-layer" aria-live="polite">
      <div className="hs-hud-top">
        <div className="hs-hud-card hs-hud-strip">
          <span className={`hs-badge ${running ? 'hs-badge-ok' : ''}`}>
            {statusText} · {t('sim.speedOption', { value: speedMultiplier })}
          </span>
          <div className="hs-metric">
            <span className="hs-metric-label">{t('hud.simClock')}</span>
            <span className="hs-metric-value">{formatSimTime(telemetry?.simTimeSec ?? 0)}</span>
          </div>
          <div className="hs-metric">
            <span className="hs-metric-label">{t('hud.rainfall')}</span>
            <span className="hs-metric-value">{formatRainRate(telemetry?.rainMmPerHr ?? 0)}</span>
          </div>
          <div className="hs-metric">
            <span className="hs-metric-label">{t('hud.dtSwe')}</span>
            <span className="hs-metric-value">{formatDtSec(telemetry?.dtSweSec ?? 0)}</span>
          </div>
          <div className="hs-metric">
            <span className="hs-metric-label">{t('hud.outflow')}</span>
            <span className="hs-metric-value">{formatDischarge(telemetry?.totalOutflowM3s ?? 0)}</span>
          </div>
          <div className="hs-metric">
            <span className="hs-metric-label">{t('hud.stepTime')}</span>
            <span className="hs-metric-value">
              {telemetry ? `${telemetry.stepMs.toFixed(1)} ms` : '—'}
            </span>
          </div>
          <div className="hs-metric">
            <span className="hs-metric-label">{t('hud.cellHover')}</span>
            <span className="hs-metric-value">
              {hoveredCell ? `${hoveredCell[0]}, ${hoveredCell[1]}` : t('hud.cellNone')}
            </span>
          </div>
          <span
            className="hs-badge"
            title={t('hud.curtainScaleTitle', { scale: curtainExaggeration })}
          >
            {t('hud.curtainScale', { scale: curtainExaggeration })}
          </span>
          {activeEditorTool !== 'navigate' ? (
            <button
              type="button"
              className="hs-btn hs-btn-active hs-btn-compact"
              onClick={onExitEditorTool}
            >
              {t(`editor.tool.${activeEditorTool}`)} · {t('editor.exitTool')}
            </button>
          ) : null}
        </div>

        {notice ? (
          <div
            className={`hs-banner ${notice.kind === 'error' ? 'hs-banner-err' : ''}`}
            role={notice.kind === 'error' ? 'alert' : 'status'}
          >
            <span>{formatNoticeMessage(notice, locale, t)}</span>
            <button type="button" className="hs-btn" onClick={onDismissNotice}>
              {t('action.dismiss')}
            </button>
          </div>
        ) : null}
      </div>

      <div className="hs-hud-bottom">
        <Hydrograph locale={locale} t={t} buffer={hydrograph} gaugeSpecs={gaugeSpecs} />

        <section className="hs-hud-card hs-hud-panel" aria-label={t('hud.mass.title')}>
          <div className="hs-hud-panel-head">
            <span>{t('hud.mass.title')}</span>
            <span className={`hs-badge ${massHealthy ? 'hs-badge-ok' : 'hs-badge-err'}`}>
              {massHealthy ? t('hud.mass.healthy') : t('hud.mass.warning')}
            </span>
          </div>
          <div className="hs-kv-grid">
            <div className="hs-kv-row">
              <span>{t('hud.mass.relativeError')}</span>
              <strong>{mass ? formatScientific(mass.relativeError) : '—'}</strong>
            </div>
            <div className="hs-kv-row">
              <span>{t('hud.mass.storage')}</span>
              <span>{mass ? formatVolumeM3(mass.currentStorageM3) : '—'}</span>
            </div>
            <div className="hs-kv-row">
              <span>{t('hud.mass.rain')}</span>
              <span>{mass ? formatVolumeM3(mass.cumRainM3) : '—'}</span>
            </div>
            <div className="hs-kv-row">
              <span>{t('hud.mass.inflow')}</span>
              <span>{mass ? formatVolumeM3(mass.cumInflowM3) : '—'}</span>
            </div>
            <div className="hs-kv-row">
              <span>{t('hud.mass.outflow')}</span>
              <span>{mass ? formatVolumeM3(mass.cumOutflowM3) : '—'}</span>
            </div>
            <div className="hs-kv-row">
              <span>{t('hud.mass.et')}</span>
              <span>{mass ? formatVolumeM3(mass.cumEtM3) : '—'}</span>
            </div>
          </div>
        </section>

        <section className="hs-hud-card hs-hud-panel" aria-label={t('hud.gauges.title')}>
          <div className="hs-hud-panel-head">
            <span>{t('hud.gauges.title')}</span>
          </div>
          {gaugeSpecs.length === 0 ? (
            <span className="hs-preset-desc">{t('hud.gauges.empty')}</span>
          ) : (
            <table className="hs-gauge-table">
              <thead>
                <tr>
                  <th>{t('hud.gauges.title')}</th>
                  <th>{t('hud.gauges.discharge')}</th>
                  <th>{t('hud.gauges.peak')}</th>
                  <th>{t('hud.gauges.maxDepth')}</th>
                </tr>
              </thead>
              <tbody>
                {gaugeSpecs.map((spec) => {
                  const reading = gaugeById.get(spec.id);
                  const peak = gaugePeaks[spec.id];
                  return (
                    <tr key={spec.id}>
                      <td>{formatGaugeLabel(locale, spec)}</td>
                      <td>{formatDischarge(reading?.dischargeM3s ?? 0)}</td>
                      <td>{formatDischarge(peak?.peakDischargeM3s ?? 0)}</td>
                      <td>{formatDepthM(reading?.maxDepthM ?? 0)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </section>
      </div>
    </div>
  );
}
