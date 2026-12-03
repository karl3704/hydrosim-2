import { type StormHyetograph } from '../../core/hydro/hyetograph';
import { type Translator } from '../../i18n/i18n';
import { formatHyetographDuration } from './hyetographPresets';

export interface HyetographChartProps {
  readonly t: Translator;
  readonly hyetograph: StormHyetograph;
  readonly simTimeSec: number;
  readonly selectedIndex: number | null;
  readonly onSelectSegment: (index: number) => void;
}

const SVG_W = 248;
const SVG_H = 110;
const PAD_L = 8;
const PAD_R = 8;
const PAD_T = 15;
const PAD_B = 20;
const PLOT_W = SVG_W - PAD_L - PAD_R;
const PLOT_H = SVG_H - PAD_T - PAD_B;

export function HyetographChart(props: HyetographChartProps) {
  const { t, hyetograph, simTimeSec, selectedIndex, onSelectSegment } = props;
  const segments = hyetograph.segments;

  let totalDur = 0;
  let maxRain = 10;
  let minTemp = 0;
  let maxTemp = 30;
  for (const seg of segments) {
    totalDur += seg.durationSec;
    if (seg.intensityMmPerHr > maxRain) maxRain = seg.intensityMmPerHr;
    if (seg.tempC < minTemp) minTemp = seg.tempC;
    if (seg.tempC > maxTemp) maxTemp = seg.tempC;
  }
  const safeDur = Math.max(1, totalDur);
  const rainCeiling = Math.ceil(maxRain / 10) * 10 || 10;
  const tempSpan = Math.max(10, maxTemp - minTemp);

  let cursorSec = 0;
  const barGeom = segments.map((seg, idx) => {
    const x0 = PAD_L + (cursorSec / safeDur) * PLOT_W;
    cursorSec += seg.durationSec;
    const x1 = PAD_L + (cursorSec / safeDur) * PLOT_W;
    const barH = (seg.intensityMmPerHr / rainCeiling) * PLOT_H;
    const tempNorm = (seg.tempC - minTemp) / tempSpan;
    const tempY = PAD_T + PLOT_H - tempNorm * PLOT_H;
    return { idx, x0, w: Math.max(2, x1 - x0), barH, tempY, midX: 0.5 * (x0 + x1), seg };
  });

  const tempPoints = barGeom.map((b) => `${b.midX.toFixed(1)},${b.tempY.toFixed(1)}`).join(' ');
  const simCursorX =
    totalDur > 0 && simTimeSec >= 0 && simTimeSec <= totalDur
      ? PAD_L + (simTimeSec / totalDur) * PLOT_W
      : null;

  return (
    <div className="hs-hyeto-chart">
      <svg
        viewBox={`0 0 ${SVG_W} ${SVG_H}`}
        className="hs-hyeto-svg"
        role="img"
        aria-label={t('storm.chartAria')}
      >
        <line
          x1={PAD_L} y1={PAD_T + PLOT_H} x2={PAD_L + PLOT_W} y2={PAD_T + PLOT_H}
          stroke="#c4bfb2" strokeWidth={1}
        />
        <line
          x1={PAD_L} y1={PAD_T} x2={PAD_L + PLOT_W} y2={PAD_T}
          stroke="#e6e3da" strokeDasharray="3 3" strokeWidth={1}
        />
        <text x={PAD_L + 1} y={PAD_T - 4} fill="#2b7ba4" fontSize="8.5" fontWeight="600">
          {t('storm.legend.rain')} · max {rainCeiling}
        </text>
        <text x={PAD_L + PLOT_W} y={PAD_T - 4} fill="#c26a19" fontSize="8.5" fontWeight="600" textAnchor="end">
          {t('storm.legend.temp')} · {Math.round(minTemp)}–{Math.round(maxTemp)}°C
        </text>

        {barGeom.map((b) => {
          const isSelected = selectedIndex === b.idx;
          const isDry = b.seg.intensityMmPerHr <= 0;
          return (
            <g
              key={b.idx}
              style={{ cursor: 'pointer' }}
              onClick={() => onSelectSegment(b.idx)}
            >
              <rect
                x={b.x0}
                y={PAD_T}
                width={b.w}
                height={PLOT_H}
                fill={isSelected ? 'rgba(22, 96, 136, 0.12)' : 'transparent'}
              />
              <rect
                x={b.x0 + 0.5}
                y={PAD_T + PLOT_H - Math.max(isDry ? 2 : 3, b.barH)}
                width={Math.max(1.5, b.w - 1)}
                height={Math.max(isDry ? 2 : 3, b.barH)}
                rx={1.5}
                fill={isDry ? '#d5d1c6' : isSelected ? '#104b6b' : '#2b7ba4'}
                stroke={isSelected ? '#1c252c' : 'none'}
                strokeWidth={isSelected ? 0.9 : 0}
              />
            </g>
          );
        })}

        {barGeom.length >= 2 ? (
          <polyline
            fill="none"
            stroke="#c26a19"
            strokeWidth={1.6}
            strokeLinejoin="round"
            points={tempPoints}
          />
        ) : null}

        {simCursorX !== null ? (
          <line
            x1={simCursorX} y1={PAD_T - 2} x2={simCursorX} y2={PAD_T + PLOT_H + 2}
            stroke="#217346" strokeWidth={1.7}
          />
        ) : null}

        <text x={PAD_L} y={SVG_H - 4} fill="#5b6a77" fontSize="9">0</text>
        <text x={PAD_L + PLOT_W * 0.5} y={SVG_H - 4} fill="#5b6a77" fontSize="9" textAnchor="middle">
          {formatHyetographDuration(totalDur * 0.5)}
        </text>
        <text x={PAD_L + PLOT_W} y={SVG_H - 4} fill="#5b6a77" fontSize="9" textAnchor="end">
          {formatHyetographDuration(totalDur)}
        </text>
      </svg>
    </div>
  );
}
