import { type GaugeStationSpec } from '../../core/hydro/gauges';
import { formatDurationCompact } from '../formatters';
import { type HydrographGaugeMetrics } from './hydrographMetrics';
import { type HydrographBufferState, type HydrographSample } from './hydrographTypes';

export const HYDROGRAPH_VIEWBOX = { width: 440, height: 168, padL: 44, padR: 36, padT: 16, padB: 22 } as const;
export const HYDROGRAPH_PLOT_W = HYDROGRAPH_VIEWBOX.width - HYDROGRAPH_VIEWBOX.padL - HYDROGRAPH_VIEWBOX.padR;
export const HYDROGRAPH_PLOT_H = HYDROGRAPH_VIEWBOX.height - HYDROGRAPH_VIEWBOX.padT - HYDROGRAPH_VIEWBOX.padB;

export const GAUGE_SERIES_COLORS: readonly string[] = [
  '#166088', '#c26a19', '#6d4c9f', '#217346', '#be3b52', '#0f766e',
] as const;

export interface RainBarRect {
  readonly x: number;
  readonly width: number;
  readonly height: number;
  readonly rainMmPerHr: number;
}

export interface DischargeSeriesGeom {
  readonly id: string;
  readonly color: string;
  readonly isFocused: boolean;
  readonly points: string;
  readonly clippedAbove: boolean;
  readonly maxDischargeM3s: number;
  readonly peakMarker: { readonly x: number; readonly y: number; readonly dischargeM3s: number } | null;
}

export interface AxisTick { readonly pos: number; readonly label: string; }

export interface LagBracketGeom {
  readonly xRain: number;
  readonly xPeakQ: number;
  readonly y: number;
  readonly midX: number;
  readonly lagTimeSec: number;
}

export interface HydrographPlotGeometry {
  readonly timeMinSec: number;
  readonly timeMaxSec: number;
  readonly qAxisMax: number;
  readonly rainAxisMax: number;
  readonly rainBars: readonly RainBarRect[];
  readonly series: readonly DischargeSeriesGeom[];
  readonly risingAreaPath: string | null;
  readonly fallingAreaPath: string | null;
  readonly peakRainX: number | null;
  readonly lagBracket: LagBracketGeom | null;
  readonly xTicks: readonly AxisTick[];
  readonly qTicks: readonly AxisTick[];
  readonly rainTicks: readonly AxisTick[];
}

/** Rounds a positive value up to a clean 1-2-2.5-5 × 10^k axis ceiling. */
export function computeNiceCeiling(value: number, minCeiling: number): number {
  const safe = Number.isFinite(value) && value > 0 ? value : 0;
  if (safe <= minCeiling) return minCeiling;
  const pow10 = 10 ** Math.floor(Math.log10(safe));
  const frac = safe / pow10;
  const mult = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 2.5 ? 2.5 : frac <= 5 ? 5 : 10;
  return mult * pow10;
}

function formatAxisNumber(v: number): string {
  if (v === 0) return '0';
  if (v >= 100) return v.toFixed(0);
  if (v >= 1) return v.toFixed(1).replace(/\.0$/, '');
  return v.toFixed(2).replace(/0$/, '');
}

export function simTimeToPlotX(timeSec: number, timeMinSec: number, timeMaxSec: number): number {
  const norm = Math.max(0, Math.min(1, (timeSec - timeMinSec) / Math.max(1e-3, timeMaxSec - timeMinSec)));
  return HYDROGRAPH_VIEWBOX.padL + norm * HYDROGRAPH_PLOT_W;
}

export function plotXToSimTime(svgX: number, timeMinSec: number, timeMaxSec: number): number {
  const norm = Math.max(0, Math.min(1, (svgX - HYDROGRAPH_VIEWBOX.padL) / HYDROGRAPH_PLOT_W));
  return timeMinSec + norm * (timeMaxSec - timeMinSec);
}

function dischargeToPlotY(q: number, qAxisMax: number, clampTop = true): number {
  const rawNorm = q / Math.max(1e-6, qAxisMax);
  const norm = clampTop ? Math.max(0, Math.min(1, rawNorm)) : Math.max(0, rawNorm);
  return HYDROGRAPH_VIEWBOX.padT + HYDROGRAPH_PLOT_H * (1 - norm);
}

function buildClosedAreaPath(
  samples: readonly HydrographSample[], gaugeId: string, tStart: number, tEnd: number,
  timeMinSec: number, timeMaxSec: number, qAxisMax: number,
): string | null {
  if (tEnd <= tStart + 1e-6) return null;
  const pts: Array<readonly [number, number]> = [];
  for (const s of samples) {
    if (s.simTimeSec + 1e-6 < tStart || s.simTimeSec - 1e-6 > tEnd) continue;
    pts.push([simTimeToPlotX(s.simTimeSec, timeMinSec, timeMaxSec), dischargeToPlotY(s.gauges[gaugeId]?.dischargeM3s ?? 0, qAxisMax)]);
  }
  if (pts.length < 2) return null;
  const baseY = HYDROGRAPH_VIEWBOX.padT + HYDROGRAPH_PLOT_H;
  const line = pts.map(([x, y]) => `L${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  return `M${pts[0]![0].toFixed(1)},${baseY.toFixed(1)} ${line} L${pts[pts.length - 1]![0].toFixed(1)},${baseY.toFixed(1)} Z`;
}

export function buildHydrographGeometry(
  buffer: HydrographBufferState,
  gaugeSpecs: readonly GaugeStationSpec[],
  focusedGaugeId: string | null,
  focusedMetrics: HydrographGaugeMetrics | null,
): HydrographPlotGeometry {
  const { padL, padT } = HYDROGRAPH_VIEWBOX;
  const samples = buffer.samples;
  const timeMinSec = samples[0]?.simTimeSec ?? 0;
  const timeMaxSec = Math.max(timeMinSec + 60, buffer.lastTimeSec, samples[samples.length - 1]?.simTimeSec ?? 0);

  let maxQ = 0;
  let maxRain = buffer.peakRainMmPerHr;
  if (focusedGaugeId) {
    const focusedTr = buffer.trackers[focusedGaugeId];
    if (focusedTr) maxQ = focusedTr.peakDischargeM3s;
    for (const s of samples) {
      const q = s.gauges[focusedGaugeId]?.dischargeM3s ?? 0;
      if (q > maxQ) maxQ = q;
    }
  } else {
    for (const spec of gaugeSpecs) {
      const tr = buffer.trackers[spec.id];
      if (tr && tr.peakDischargeM3s > maxQ) maxQ = tr.peakDischargeM3s;
    }
  }
  for (const s of samples) if (s.rainMmPerHr > maxRain) maxRain = s.rainMmPerHr;

  const qAxisMax = computeNiceCeiling(maxQ * 1.15, 0.5);
  const rainAxisMax = computeNiceCeiling(maxRain, 10);
  const maxRainBarH = HYDROGRAPH_PLOT_H * 0.34;

  const rainBars: RainBarRect[] = [];
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    if (s.rainMmPerHr <= 0) continue;
    const x0 = simTimeToPlotX(s.simTimeSec, timeMinSec, timeMaxSec);
    const x1 = simTimeToPlotX(i + 1 < samples.length ? samples[i + 1]!.simTimeSec : timeMaxSec, timeMinSec, timeMaxSec);
    const width = Math.min(Math.max(2, x1 - x0), padL + HYDROGRAPH_PLOT_W - x0);
    rainBars.push({ x: x0, width, height: Math.max(2, (s.rainMmPerHr / rainAxisMax) * maxRainBarH), rainMmPerHr: s.rainMmPerHr });
  }

  const series: DischargeSeriesGeom[] = gaugeSpecs.map((spec, idx) => {
    const color = GAUGE_SERIES_COLORS[idx % GAUGE_SERIES_COLORS.length]!;
    const isFocused = spec.id === focusedGaugeId;
    let seriesMaxQ = buffer.trackers[spec.id]?.peakDischargeM3s ?? 0;
    const points = samples
      .map((s) => {
        const q = s.gauges[spec.id]?.dischargeM3s ?? 0;
        if (q > seriesMaxQ) seriesMaxQ = q;
        return `${simTimeToPlotX(s.simTimeSec, timeMinSec, timeMaxSec).toFixed(1)},${dischargeToPlotY(q, qAxisMax, isFocused).toFixed(1)}`;
      })
      .join(' ');
    const clippedAbove = !isFocused && seriesMaxQ > qAxisMax * 1.005;
    const tr = buffer.trackers[spec.id];
    const peakVisible = tr !== undefined && tr.peakDischargeM3s > 1e-4 && (isFocused || tr.peakDischargeM3s <= qAxisMax);
    const peakMarker = peakVisible
      ? { x: simTimeToPlotX(tr.timeToPeakSec, timeMinSec, timeMaxSec), y: dischargeToPlotY(tr.peakDischargeM3s, qAxisMax, true), dischargeM3s: tr.peakDischargeM3s }
      : null;
    return { id: spec.id, color, isFocused, points, clippedAbove, maxDischargeM3s: seriesMaxQ, peakMarker };
  });

  const risingAreaPath =
    focusedGaugeId && focusedMetrics && focusedMetrics.risingStartSec !== null && focusedMetrics.timeToPeakSec !== null
      ? buildClosedAreaPath(samples, focusedGaugeId, focusedMetrics.risingStartSec, focusedMetrics.timeToPeakSec, timeMinSec, timeMaxSec, qAxisMax)
      : null;

  const fallingAreaPath =
    focusedGaugeId && focusedMetrics && focusedMetrics.timeToPeakSec !== null && focusedMetrics.fallingLimbSec !== null
      ? buildClosedAreaPath(samples, focusedGaugeId, focusedMetrics.timeToPeakSec, buffer.lastTimeSec, timeMinSec, timeMaxSec, qAxisMax)
      : null;

  const effectivePeakRainSec =
    focusedMetrics?.lagPeakRainTimeSec ??
    (buffer.peakRainTimeSec !== null && buffer.peakRainMmPerHr > 0 ? buffer.peakRainTimeSec : null);
  const peakRainX =
    effectivePeakRainSec !== null
      ? simTimeToPlotX(effectivePeakRainSec, timeMinSec, timeMaxSec)
      : null;

  let lagBracket: LagBracketGeom | null = null;
  const effectivePeakQSec = focusedMetrics?.lagPeakQTimeSec ?? focusedMetrics?.timeToPeakSec ?? null;
  if (peakRainX !== null && focusedMetrics && focusedMetrics.lagTimeSec !== null && effectivePeakQSec !== null) {
    const xPeakQ = simTimeToPlotX(effectivePeakQSec, timeMinSec, timeMaxSec);
    lagBracket = { xRain: peakRainX, xPeakQ, y: padT + maxRainBarH + 8, midX: 0.5 * (peakRainX + xPeakQ), lagTimeSec: focusedMetrics.lagTimeSec };
  }

  const xTicks: AxisTick[] = [0, 0.5, 1].map((f) => ({
    pos: padL + f * HYDROGRAPH_PLOT_W,
    label: formatDurationCompact(timeMinSec + f * (timeMaxSec - timeMinSec)),
  }));
  const qTicks: AxisTick[] = [0, 0.5, 1].map((f) => ({
    pos: padT + HYDROGRAPH_PLOT_H * (1 - f),
    label: formatAxisNumber(qAxisMax * f),
  }));
  const rainTicks: AxisTick[] = [0, 1].map((f) => ({
    pos: padT + maxRainBarH * f,
    label: f === 0 ? '0' : formatAxisNumber(rainAxisMax),
  }));

  return {
    timeMinSec, timeMaxSec, qAxisMax, rainAxisMax, rainBars, series,
    risingAreaPath, fallingAreaPath, peakRainX, lagBracket, xTicks, qTicks, rainTicks,
  };
}
