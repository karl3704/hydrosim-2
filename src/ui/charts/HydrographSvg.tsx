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

/** Light cartographic dual-axis SVG storm hydrograph plot (rain bars + gauge Q(t) + limbs + lag). */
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
        <defs>
          <clipPath id="hs-hydro-plot-clip">
            <rect x={padL} y={padT} width={HYDROGRAPH_PLOT_W} height={HYDROGRAPH_PLOT_H} />
          </clipPath>
        </defs>
        {geom.qTicks.map((tick, idx) => (
          <g key={`q-${idx}`}>
            <line
              x1={padL}
              y1={tick.pos}
              x2={plotRight}
              y2={tick.pos}
              stroke={idx === 0 ? '#c4bfb2' : '#e6e3da'}
              strokeDasharray={idx === 0 ? undefined : '3 3'}
              strokeWidth={1}
            />
            <text x={padL - 5} y={tick.pos + 3} fill="#5b6a77" fontSize="9" textAnchor="end">
              {tick.label}
            </text>
          </g>
        ))}

        <line x1={padL} y1={padT} x2={padL} y2={plotBottom} stroke="#c4bfb2" strokeWidth={1} />
        <line x1={plotRight} y1={padT} x2={plotRight} y2={plotBottom} stroke="#9ec5db" strokeWidth={1} />

        <text x={4} y={10} fill="#5b6a77" fontSize="8.5" fontWeight="600" textAnchor="start">
          {t('hydro.axis.discharge')}
        </text>
        <text x={width - 4} y={10} fill="#166088" fontSize="8.5" fontWeight="600" textAnchor="end">
          {t('hydro.axis.rain')}
        </text>

        {geom.rainTicks.map((tick, idx) => (
          <text key={`r-${idx}`} x={plotRight + 4} y={tick.pos + 3} fill="#166088" fontSize="8.5">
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
            fill="rgba(22, 96, 136, 0.24)"
          />
        ))}

        {geom.risingAreaPath ? <path d={geom.risingAreaPath} fill="rgba(180, 83, 9, 0.12)" /> : null}
        {geom.fallingAreaPath ? <path d={geom.fallingAreaPath} fill="rgba(33, 115, 70, 0.11)" /> : null}

        {geom.peakRainX !== null ? (
          <line
            x1={geom.peakRainX}
            y1={padT}
            x2={geom.peakRainX}
            y2={plotBottom}
            stroke="rgba(22, 96, 136, 0.45)"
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
              stroke="#9a4a0c"
              strokeWidth={1.3}
            />
            <line x1={geom.lagBracket.xRain} y1={geom.lagBracket.y - 3} x2={geom.lagBracket.xRain} y2={geom.lagBracket.y + 3} stroke="#9a4a0c" strokeWidth={1.3} />
            <line x1={geom.lagBracket.xPeakQ} y1={geom.lagBracket.y - 3} x2={geom.lagBracket.xPeakQ} y2={geom.lagBracket.y + 3} stroke="#9a4a0c" strokeWidth={1.3} />
            <text x={geom.lagBracket.midX} y={geom.lagBracket.y - 4} fill="#9a4a0c" fontSize="8.5" fontWeight="600" textAnchor="middle">
              {formatDurationCompact(geom.lagBracket.lagTimeSec)}
            </text>
          </g>
        ) : null}

        <g clipPath="url(#hs-hydro-plot-clip)">
          {geom.series.map((s) =>
            s.points.length > 0 ? (
              <g key={s.id}>
                <polyline
                  fill="none"
                  stroke={s.color}
                  strokeOpacity={s.isFocused ? 1 : 0.28}
                  strokeWidth={s.isFocused ? 2.1 : 1.15}
                  strokeLinejoin="round"
                  points={s.points}
                />
                {s.peakMarker ? (
                  <circle
                    cx={s.peakMarker.x}
                    cy={s.peakMarker.y}
                    r={s.isFocused ? 3.3 : 2.1}
                    fill={s.color}
                    fillOpacity={s.isFocused ? 1 : 0.45}
                    stroke="#ffffff"
                    strokeWidth={1.2}
                  />
                ) : null}
              </g>
            ) : null,
          )}
        </g>

        {geom.series.some((s) => s.clippedAbove) ? (
          <g className="hs-hydro-clipped-note" aria-label={t('hydro.clippedHint')}>
            <rect x={padL + 6} y={padT + 2} width={118} height={13} rx={3} fill="rgba(248, 247, 243, 0.92)" stroke="#c4bfb2" strokeWidth={0.7} />
            <text x={padL + 11} y={padT + 11} fill="#5b6a77" fontSize="8" fontWeight="600">
              {`↑ ${t('hydro.clippedHint')}`}
            </text>
          </g>
        ) : null}

        {hoverX !== null ? (
          <line
            x1={hoverX}
            y1={padT}
            x2={hoverX}
            y2={plotBottom}
            stroke="rgba(28, 37, 44, 0.45)"
            strokeDasharray="3 2"
            strokeWidth={1}
          />
        ) : null}

        {geom.xTicks.map((tick, idx) => (
          <text
            key={`x-${idx}`}
            x={tick.pos}
            y={height - 5}
            fill="#5b6a77"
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
