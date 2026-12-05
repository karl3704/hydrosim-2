import { type TelemetrySnapshot } from '../../core/engine/multiRateScheduler';
import { type GaugeStationSpec } from '../../core/hydro/gauges';
import { formatGaugeLabel, type Locale, type Translator } from '../../i18n/i18n';
import { type ComputeEngineInfo } from '../../worker/computeBackendSelect';
import { type V2TelemetrySnapshot } from '../../worker/protocol';
import {
  formatDepthM,
  formatDischarge,
  formatDtSec,
  formatEurBand,
  formatScientific,
  formatSnowMm,
  formatVolumeM3,
  isMassErrorHealthy,
} from '../formatters';
import { type GaugePeakRecord } from '../simControllerState';

export interface DiagnosticsDrawerProps {
  readonly locale: Locale;
  readonly t: Translator;
  readonly telemetry: TelemetrySnapshot | null;
  readonly v2: V2TelemetrySnapshot | null;
  readonly gaugeSpecs: readonly GaugeStationSpec[];
  readonly gaugePeaks: Readonly<Record<string, GaugePeakRecord>>;
  readonly hoveredCell: readonly [number, number] | null;
  readonly curtainExaggeration: number;
  readonly computeEngine?: ComputeEngineInfo | null;
}

/** Progressive-disclosure details & validation panel (collapsed by default). */
export function DiagnosticsDrawer(props: DiagnosticsDrawerProps) {
  const { locale, t, telemetry, v2, gaugeSpecs, gaugePeaks, curtainExaggeration } = props;

  const mass = telemetry?.massBalance ?? null;
  const massHealthy = mass ? isMassErrorHealthy(mass.relativeError) : true;
  const gaugeById = new Map(telemetry?.gauges.map((g) => [g.id, g]) ?? []);
  const hasStarted = (telemetry?.simTimeSec ?? 0) > 0;
  const hasV2Assets = Boolean(v2 && (v2.buildings.length > 0 || v2.defences.length > 0));

  return (
    <aside
      id="hs-diagnostics-drawer"
      className="hs-float-card hs-diag-drawer"
      aria-label={t('hud.diagnostics.title')}
    >
      <section className="hs-diag-section" aria-label={t('hud.gauges.title')}>
        <div className="hs-panel-head">
          <span>{t('hud.gauges.title')}</span>
        </div>
        {gaugeSpecs.length === 0 ? (
          <p className="hs-helper-text">{t('hud.gauges.empty')}</p>
        ) : (
          <table className="hs-gauge-table">
            <thead>
              <tr>
                <th>{t('hud.gauges.station')}</th>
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
                    <td>{formatDischarge(reading?.dischargeM3s ?? 0, locale)}</td>
                    <td>{hasStarted ? formatDischarge(peak?.peakDischargeM3s ?? 0, locale) : '—'}</td>
                    <td>{formatDepthM(reading?.maxDepthM ?? 0, locale)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      <section className="hs-diag-section" aria-label={t('hud.mass.title')}>
        <div className="hs-panel-head">
          <span>{t('hud.mass.title')}</span>
          <span className={`hs-tag ${massHealthy ? 'hs-tag-ok' : 'hs-tag-err'}`}>
            {massHealthy ? t('hud.mass.healthy') : t('hud.mass.warning')}
          </span>
        </div>
        <div className="hs-kv-grid">
          <div className="hs-kv-row">
            <span>{t('hud.mass.storage')}</span>
            <span>{mass ? formatVolumeM3(mass.currentStorageM3, locale) : '—'}</span>
          </div>
          <div className="hs-kv-row">
            <span>{t('hud.mass.rain')}</span>
            <span>{mass ? formatVolumeM3(mass.cumRainM3, locale) : '—'}</span>
          </div>
          <div className="hs-kv-row">
            <span>{t('hud.mass.inflow')}</span>
            <span>{mass ? formatVolumeM3(mass.cumInflowM3, locale) : '—'}</span>
          </div>
          <div className="hs-kv-row">
            <span>{t('hud.mass.outflow')}</span>
            <span>{mass ? formatVolumeM3(mass.cumOutflowM3, locale) : '—'}</span>
          </div>
          {mass && mass.cumDrainageM3 > 0 ? (
            <div className="hs-kv-row">
              <span>{t('hud.mass.drainage')}</span>
              <span>{formatVolumeM3(mass.cumDrainageM3, locale)}</span>
            </div>
          ) : null}
          <div className="hs-kv-row">
            <span>{t('hud.mass.et')}</span>
            <span>{mass ? formatVolumeM3(mass.cumEtM3, locale) : '—'}</span>
          </div>
          <div className="hs-kv-row">
            <span>{t('hud.mass.relativeError')}</span>
            <strong>{mass ? formatScientific(mass.relativeError) : '—'}</strong>
          </div>
        </div>
      </section>

      <section className="hs-diag-section" aria-label={t('hud.diagnostics.engineTitle')}>
        <div className="hs-panel-head">
          <span>{t('hud.diagnostics.engineTitle')}</span>
        </div>
        <div className="hs-kv-grid hs-kv-grid-stack">
          <div className="hs-kv-row">
            <span>{t('hud.dtSwe')}</span>
            <span>{formatDtSec(telemetry?.dtSweSec ?? 0, locale)}</span>
          </div>
          <div className="hs-kv-row">
            <span>{t('hud.stepTime')}</span>
            <span>{telemetry ? `${telemetry.stepMs.toFixed(1)} ms` : '—'}</span>
          </div>
          {props.computeEngine ? (
            <div className="hs-kv-row" title={t('hud.computeEngineHint')}>
              <span>{t('hud.computeEngine')}</span>
              <span>{t(props.computeEngine.id === 'wasm' ? 'hud.computeEngine.wasm' : 'hud.computeEngine.ts')}</span>
            </div>
          ) : null}
          <div
            className="hs-kv-row"
            title={t('hud.curtainScaleTitle', { scale: curtainExaggeration })}
          >
            <span>{t('hud.curtainScaleLabel')}</span>
            <span>{t('hud.curtainScale', { scale: curtainExaggeration })}</span>
          </div>
        </div>
      </section>

      {v2 && (hasV2Assets || v2.maxSnowSweMm > 0) ? (
        <section className="hs-diag-section" aria-label={t('hud.v2.sectionTitle')}>
          <div className="hs-panel-head">
            <span>{t('hud.v2.sectionTitle')}</span>
          </div>
          <div className="hs-v2-kv-stack">
            {hasV2Assets ? (
              <div className="hs-kv-row">
                <span>{t('hud.v2.damageRange')}</span>
                <strong>{formatEurBand(v2.damage.totalDamageEur, locale)}</strong>
              </div>
            ) : null}
            {v2.buildings.length > 0 ? (
              <div className="hs-kv-row">
                <span>{t('hud.v2.buildings')}</span>
                <span>
                  {t('v2.buildings.tally', {
                    intact: v2.buildings.length - v2.damage.damagedBuildingCount - v2.damage.collapsedBuildingCount,
                    damaged: v2.damage.damagedBuildingCount,
                    collapsed: v2.damage.collapsedBuildingCount,
                  })}
                </span>
              </div>
            ) : null}
            {v2.maxSnowSweMm > 0 ? (
              <div className="hs-kv-row">
                <span>{t('hud.v2.snowPeak')}</span>
                <span>{formatSnowMm(v2.maxSnowSweMm, locale)}</span>
              </div>
            ) : null}
          </div>
        </section>
      ) : null}
    </aside>
  );
}
