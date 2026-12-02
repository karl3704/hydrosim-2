import { type PointerEvent } from 'react';
import { type Translator } from '../../i18n/i18n';
import { formatDurationCompact } from '../formatters';
import {
  HYDROGRAPH_PLOT_H,
  HYDROGRAPH_PLOT_W,
  HYDROGRAPH_VIEWBOX,
  type HydrographPlotGeometry,
} from './hydrographGeometry';

export interface HydrographSvgProps {
  readonly t: Translator;
  readonly geom: HydrographPlotGeometry;
  readonly hoverX: number | null;
  readonly onPointerMove: (event: PointerEvent<SVGSVGElement>) => void;
  readonly onPointerLeave: () => void;
}

/** Pure dual-axis SVG storm hydrograph plot (inverted rainfall bars + gauge Q(t) + limbs + lag bracket). */
export function HydrographSvg(props: HydrographSvgProps) {
  const { t, geom, hoverX, onPointerMove, onPointerLeave } = props;
  const { width, height, padL, padT } = HYDROGRAPH_VIEWBOX;
  const plotRight = padL + HYDROGRAPH_PLOT_W;
  const plotBottom = padT + HYDROGRAPH_PLOT_H;

  return (
    <div className="hs-hydro-plot">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="hs-hydro-svg"
        role="img"
        aria-label={t('hydro.chartAria')}
        onPointerMove={onPointerMove}
        onPointerLeave={onPointerLeave}
      >
        {geom.qTicks.map((tick, idx) => (
          <g key={`q-${idx}`}>
            <line
              x1={padL}
              y1={tick.pos}
              x2={plotRight}
              y2={tick.pos}
              stroke={idx === 0 ? 'rgba(148,179,209,0.42)' : 'rgba(148,179,209,0.16)'}
              strokeDasharray={idx === 0 ? undefined : '3 3'}
              strokeWidth={1}
            />
            <text x={padL - 4} y={tick.pos + 3} fill="#9eb3c8" fontSize="9" textAnchor="end">
              {tick.label}
            </text>
          </g>
        ))}

        <line x1={padL} y1={padT} x2={padL} y2={plotBottom} stroke="rgba(148,179,209,0.35)" strokeWidth={1} />
        <line x1={plotRight} y1={padT} x2={plotRight} y2={plotBottom} stroke="rgba(56,189,248,0.28)" strokeWidth={1} />

        <text x={padL - 4} y={10} fill="#9eb3c8" fontSize="8.5" textAnchor="end">
          {t('hydro.axis.discharge')}
        </text>
        <text x={plotRight + 4} y={10} fill="#7dd3fc" fontSize="8.5" textAnchor="start">
          {t('hydro.axis.rain')}
        </text>

        {geom.rainTicks.map((tick, idx) => (
          <text key={`r-${idx}`} x={plotRight + 4} y={tick.pos + 3} fill="#7dd3fc" fontSize="8.5">
            {tick.label}
          </text>
        ))}

        {geom.rainBars.map((bar, idx) => (
          <rect
            key={`rb-${idx}`}
            x={bar.x}
            y={padT}
            width={bar.width}
            height={bar.height}
            fill="rgba(56, 189, 248, 0.34)"
          />
        ))}

        {geom.risingAreaPath ? <path d={geom.risingAreaPath} fill="rgba(245, 158, 11, 0.16)" /> : null}
        {geom.fallingAreaPath ? <path d={geom.fallingAreaPath} fill="rgba(34, 197, 94, 0.14)" /> : null}

        {geom.peakRainX !== null ? (
          <line
            x1={geom.peakRainX}
            y1={padT}
            x2={geom.peakRainX}
            y2={plotBottom}
            stroke="rgba(125, 211, 252, 0.55)"
            strokeDasharray="2 3"
            strokeWidth={1}
          />
        ) : null}

        {geom.lagBracket && Math.abs(geom.lagBracket.xPeakQ - geom.lagBracket.xRain) >= 4 ? (
          <g>
            <line
              x1={geom.lagBracket.xRain}
              y1={geom.lagBracket.y}
              x2={geom.lagBracket.xPeakQ}
              y2={geom.lagBracket.y}
              stroke="#fde68a"
              strokeWidth={1.3}
            />
            <line x1={geom.lagBracket.xRain} y1={geom.lagBracket.y - 3} x2={geom.lagBracket.xRain} y2={geom.lagBracket.y + 3} stroke="#fde68a" strokeWidth={1.3} />
            <line x1={geom.lagBracket.xPeakQ} y1={geom.lagBracket.y - 3} x2={geom.lagBracket.xPeakQ} y2={geom.lagBracket.y + 3} stroke="#fde68a" strokeWidth={1.3} />
            <text x={geom.lagBracket.midX} y={geom.lagBracket.y - 4} fill="#fde68a" fontSize="8.5" textAnchor="middle">
              {formatDurationCompact(geom.lagBracket.lagTimeSec)}
            </text>
          </g>
        ) : null}

        {geom.series.map((s) =>
          s.points.length > 0 ? (
            <g key={s.id}>
              <polyline
                fill="none"
                stroke={s.color}
                strokeOpacity={s.isFocused ? 1 : 0.55}
                strokeWidth={s.isFocused ? 2.1 : 1.3}
                strokeLinejoin="round"
                points={s.points}
              />
              {s.peakMarker ? (
                <circle
                  cx={s.peakMarker.x}
                  cy={s.peakMarker.y}
                  r={s.isFocused ? 3.2 : 2.2}
                  fill={s.color}
                  stroke="#0c141d"
                  strokeWidth={1}
                />
              ) : null}
            </g>
          ) : null,
        )}

        {hoverX !== null ? (
          <line
            x1={hoverX}
            y1={padT}
            x2={hoverX}
            y2={plotBottom}
            stroke="rgba(238, 245, 251, 0.7)"
            strokeDasharray="3 2"
            strokeWidth={1}
          />
        ) : null}

        {geom.xTicks.map((tick, idx) => (
          <text
            key={`x-${idx}`}
            x={tick.pos}
            y={height - 5}
            fill="#9eb3c8"
            fontSize="9"
            textAnchor={idx === 0 ? 'start' : idx === geom.xTicks.length - 1 ? 'end' : 'middle'}
          >
            {tick.label}
          </text>
        ))}
      </svg>
    </div>
  );
}
