import { useMemo, useState, type PointerEvent } from 'react';
import { type GaugeStationSpec } from '../../core/hydro/gauges';
import { translateDynamic, type Locale, type Translator } from '../../i18n/i18n';
import {
  formatDepthM,
  formatDischarge,
  formatDurationCompact,
  formatRainRate,
  formatSimTime,
} from '../formatters';
import {
  GAUGE_SERIES_COLORS,
  HYDROGRAPH_VIEWBOX,
  buildHydrographGeometry,
  plotXToSimTime,
  simTimeToPlotX,
} from './hydrographGeometry';
import { computeGaugeHydrographMetrics, type HydrographLimbPhase } from './hydrographMetrics';
import { findNearestSampleIndex, type HydrographBufferState } from './hydrographSeries';
import { HydrographSvg } from './HydrographSvg';

export interface HydrographProps {
  readonly locale: Locale;
  readonly t: Translator;
  readonly buffer: HydrographBufferState;
  readonly gaugeSpecs: readonly GaugeStationSpec[];
}

function phaseBadgeClass(phase: HydrographLimbPhase): string {
  if (phase === 'rising') return 'hs-badge hs-badge-warn';
  if (phase === 'peak') return 'hs-badge hs-badge-err';
  if (phase === 'falling') return 'hs-badge hs-badge-ok';
  return 'hs-badge';
}

export function Hydrograph(props: HydrographProps) {
  const { locale, t, buffer, gaugeSpecs } = props;
  const [collapsed, setCollapsed] = useState(false);
  const [selectedGaugeId, setSelectedGaugeId] = useState<string | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const focusedGaugeId = useMemo(() => {
    if (gaugeSpecs.length === 0) return null;
    if (selectedGaugeId && gaugeSpecs.some((g) => g.id === selectedGaugeId)) return selectedGaugeId;
    return gaugeSpecs[0]!.id;
  }, [gaugeSpecs, selectedGaugeId]);

  const focusedMetrics = useMemo(
    () => (focusedGaugeId ? computeGaugeHydrographMetrics(buffer, focusedGaugeId) : null),
    [buffer, focusedGaugeId],
  );

  const geom = useMemo(
    () => buildHydrographGeometry(buffer, gaugeSpecs, focusedGaugeId, focusedMetrics),
    [buffer, gaugeSpecs, focusedGaugeId, focusedMetrics],
  );

  const hoveredSample =
    hoverIdx !== null && hoverIdx >= 0 && hoverIdx < buffer.samples.length
      ? buffer.samples[hoverIdx]!
      : null;

  const hoverX = hoveredSample
    ? simTimeToPlotX(hoveredSample.simTimeSec, geom.timeMinSec, geom.timeMaxSec)
    : null;

  const handlePointerMove = (event: PointerEvent<SVGSVGElement>): void => {
    if (buffer.samples.length === 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const svgX = ((event.clientX - rect.left) / rect.width) * HYDROGRAPH_VIEWBOX.width;
    const idx = findNearestSampleIndex(buffer.samples, plotXToSimTime(svgX, geom.timeMinSec, geom.timeMaxSec));
    setHoverIdx(idx >= 0 ? idx : null);
  };

  const phase = focusedMetrics?.phase ?? 'baseflow';

  return (
    <section
      className={`hs-hud-card hs-hydro-card ${collapsed ? 'is-collapsed' : ''}`}
      aria-label={t('hydro.title')}
    >
      <div className="hs-hud-panel-head">
        <div className="hs-hydro-title-group">
          <span>{t('hydro.title')}</span>
          {focusedMetrics ? (
            <span className={phaseBadgeClass(phase)}>{t(`hydro.phase.${phase}`)}</span>
          ) : null}
        </div>
        <button
          type="button"
          className="hs-btn hs-btn-compact hs-btn-icon"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((v) => !v)}
        >
          {collapsed ? t('hydro.expand') : t('hydro.collapse')}
        </button>
      </div>

      {collapsed ? null : gaugeSpecs.length === 0 ? (
        <span className="hs-preset-desc">{t('hydro.emptyGauges')}</span>
      ) : (
        <>
          <div className="hs-hydro-chips" role="group" aria-label={t('hydro.selectGaugeAria')}>
            {gaugeSpecs.map((spec, idx) => {
              const color = GAUGE_SERIES_COLORS[idx % GAUGE_SERIES_COLORS.length]!;
              const isActive = spec.id === focusedGaugeId;
              return (
                <button
                  key={spec.id}
                  type="button"
                  className={`hs-hydro-chip ${isActive ? 'is-active' : ''}`}
                  aria-pressed={isActive}
                  onClick={() => setSelectedGaugeId(spec.id)}
                >
                  <span className="hs-hydro-dot" style={{ backgroundColor: color }} />
                  <span>{translateDynamic(locale, spec.labelKey, spec.id)}</span>
                </button>
              );
            })}
          </div>

          <HydrographSvg
            t={t}
            geom={geom}
            hoverX={hoverX}
            onPointerMove={handlePointerMove}
            onPointerLeave={() => setHoverIdx(null)}
          />

          {hoveredSample ? (
            <div className="hs-hydro-scrub">
              <span>{formatSimTime(hoveredSample.simTimeSec)}</span>
              <span>{formatRainRate(hoveredSample.rainMmPerHr)}</span>
              {focusedGaugeId ? (
                <span>
                  {formatDischarge(hoveredSample.gauges[focusedGaugeId]?.dischargeM3s ?? 0)} ·{' '}
                  {formatDepthM(hoveredSample.gauges[focusedGaugeId]?.maxDepthM ?? 0)}
                </span>
              ) : null}
            </div>
          ) : (
            <div className="hs-hydro-metrics">
              <div className="hs-hydro-stat">
                <span>{t('hydro.metric.peakQ')}</span>
                <strong>{formatDischarge(focusedMetrics?.peakDischargeM3s ?? 0)}</strong>
              </div>
              <div className="hs-hydro-stat">
                <span>{t('hydro.metric.lagTime')}</span>
                <strong>{formatDurationCompact(focusedMetrics?.lagTimeSec ?? null)}</strong>
              </div>
              <div className="hs-hydro-stat">
                <span>{t('hydro.metric.risingLimb')}</span>
                <strong>{formatDurationCompact(focusedMetrics?.risingLimbSec ?? null)}</strong>
              </div>
              <div className="hs-hydro-stat">
                <span>{t('hydro.metric.fallingLimb')}</span>
                <strong>{formatDurationCompact(focusedMetrics?.fallingLimbSec ?? null)}</strong>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
