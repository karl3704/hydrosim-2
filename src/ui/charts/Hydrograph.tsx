import { useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { type GaugeStationSpec } from '../../core/hydro/gauges';
import { formatGaugeLabel, type Locale, type Translator } from '../../i18n/i18n';
import {
  formatDepthM,
  formatDischarge,
  formatDurationCompact,
  formatRainRate,
  formatSimTime,
} from '../formatters';
import { ChartIcon, ChevronIcon } from '../icons';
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
  readonly forceExpanded?: boolean;
  readonly autoCollapseForInspector?: boolean;
}

function phaseTagClass(phase: HydrographLimbPhase): string {
  if (phase === 'rising') return 'hs-tag hs-tag-warn';
  if (phase === 'peak') return 'hs-tag hs-tag-err';
  if (phase === 'falling') return 'hs-tag hs-tag-ok';
  return 'hs-tag';
}

export function Hydrograph(props: HydrographProps) {
  const { locale, t, buffer, gaugeSpecs, forceExpanded, autoCollapseForInspector = false } = props;
  const [collapsed, setCollapsed] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 900 : false,
  );
  const wasOpenBeforeInspectorRef = useRef<boolean>(false);
  const prevAutoCollapseRef = useRef<boolean>(false);
  useEffect(() => {
    if (forceExpanded) setCollapsed(false);
  }, [forceExpanded]);
  useEffect(() => {
    if (autoCollapseForInspector === prevAutoCollapseRef.current) return;
    prevAutoCollapseRef.current = autoCollapseForInspector;
    if (forceExpanded) return;
    if (autoCollapseForInspector) {
      const compactViewport = typeof window !== 'undefined' && window.innerHeight <= 800;
      if (compactViewport) {
        setCollapsed((curr) => {
          wasOpenBeforeInspectorRef.current = !curr;
          return true;
        });
      }
    } else if (wasOpenBeforeInspectorRef.current) {
      wasOpenBeforeInspectorRef.current = false;
      setCollapsed(false);
    }
  }, [autoCollapseForInspector, forceExpanded]);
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

  const focusedGaugeSpec = useMemo(
    () => (focusedGaugeId ? gaugeSpecs.find((g) => g.id === focusedGaugeId) ?? null : null),
    [gaugeSpecs, focusedGaugeId],
  );
  const focusedGaugeLabel = focusedGaugeSpec ? formatGaugeLabel(locale, focusedGaugeSpec) : null;

  const phase = focusedMetrics?.phase ?? 'baseflow';
  const hasStarted = buffer.lastTimeSec > 0;

  return (
    <section
      data-tutorial-id="hydrograph"
      className={`hs-float-card hs-hydro-card ${collapsed ? 'is-collapsed' : ''}`}
      aria-label={t('hydro.title')}
    >
      <div className="hs-panel-head">
        <div className="hs-hydro-title-group">
          <ChartIcon size={14} />
          <span>{t('hydro.title')}</span>
          {focusedMetrics && hasStarted && !collapsed && (phase !== 'baseflow' || focusedMetrics.peakDischargeM3s > 1e-3 || focusedMetrics.currentDischargeM3s > 1e-3) ? (
            <span className={phaseTagClass(phase)}>{t(`hydro.phase.${phase}`)}</span>
          ) : null}
          {focusedMetrics && hasStarted && collapsed && focusedMetrics.peakDischargeM3s > 0 ? (
            <span className="hs-preset-meta">
              {focusedGaugeLabel ? `${focusedGaugeLabel} · ` : ''}{formatDischarge(focusedMetrics.peakDischargeM3s, locale)}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          className="hs-btn hs-btn-compact hs-btn-ghost"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((v) => !v)}
        >
          <span>{collapsed ? t('hydro.expand') : t('hydro.collapse')}</span>
          <ChevronIcon size={13} open={!collapsed} />
        </button>
      </div>

      {collapsed ? null : gaugeSpecs.length === 0 ? (
        <p className="hs-helper-text">{t('hydro.emptyGauges')}</p>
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
                  <span>{formatGaugeLabel(locale, spec)}</span>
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
                <strong>{hasStarted ? formatDischarge(focusedMetrics?.peakDischargeM3s ?? 0, locale) : '—'}</strong>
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
