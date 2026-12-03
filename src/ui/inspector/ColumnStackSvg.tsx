import { type Translator } from '../../i18n/i18n';
import { type ColumnInspectorViewModel } from './columnViewModel';

export interface ColumnStackSvgProps {
  readonly t: Translator;
  readonly viewModel: ColumnInspectorViewModel;
}

const SVG_W = 248;
const BAR_X = 4;
const BAR_W = 72;
const LABEL_X = 84;
const PCT_X = 244;
const MIN_ROW_H = 18;
const TARGET_STACK_H = 148;

interface PositionedLayer {
  readonly y: number;
  readonly h: number;
  readonly topM: number;
  readonly bottomM: number;
}

/**
 * Computes proportional vertical row heights with a readable minimum floor so thin topsoil
 * layers (0.15-0.25 m) remain clearly legible alongside thick bedrock horizons.
 */
function layoutLayerBands(
  layers: ColumnInspectorViewModel['layers'],
  startY: number,
): { readonly positions: PositionedLayer[]; readonly stackHeight: number } {
  const n = layers.length;
  if (n === 0) return { positions: [], stackHeight: 0 };
  const rawTotal = layers.reduce((acc, l) => acc + Math.max(0.05, l.thicknessM), 0);
  const minTotal = n * MIN_ROW_H;
  const flexBudget = Math.max(0, TARGET_STACK_H - minTotal);

  const positions: PositionedLayer[] = [];
  let y = startY;
  for (const l of layers) {
    const weight = Math.max(0.05, l.thicknessM) / Math.max(1e-6, rawTotal);
    const h = MIN_ROW_H + weight * flexBudget;
    positions.push({ y, h, topM: l.topDepthM, bottomM: l.topDepthM + Math.max(0, l.thicknessM) });
    y += h;
  }
  return { positions, stackHeight: y - startY };
}

function mapDepthToY(depthM: number, positions: readonly PositionedLayer[], fallbackY: number): number {
  for (const p of positions) {
    if (depthM <= p.bottomM + 1e-6) {
      const span = Math.max(1e-6, p.bottomM - p.topM);
      const frac = Math.max(0, Math.min(1, (depthM - p.topM) / span));
      return p.y + frac * p.h;
    }
  }
  const last = positions[positions.length - 1];
  return last ? last.y + last.h : fallbackY;
}

/** Vertical SVG soil column cross-section (surface water -> 5..10 soil layers -> bedrock). */
export function ColumnStackSvg(props: ColumnStackSvgProps) {
  const { t, viewModel } = props;
  const hasWater = viewModel.surfaceWaterDepthM > 1e-4;
  const waterBandH = hasWater ? 14 : 0;
  const startY = 4 + waterBandH;
  const { positions, stackHeight } = layoutLayerBands(viewModel.layers, startY);
  const totalH = startY + stackHeight + 6;
  const gwY =
    viewModel.groundwaterDepthM !== null && positions.length > 0
      ? mapDepthToY(viewModel.groundwaterDepthM, positions, startY)
      : null;

  return (
    <svg
      className="hs-col-svg"
      viewBox={`0 0 ${SVG_W} ${totalH}`}
      role="img"
      aria-label={t('inspect.svgAria')}
    >
      <defs>
        <pattern id="hs-col-rock-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(35)">
          <line x1="0" y1="0" x2="0" y2="6" stroke="rgba(255,255,255,0.28)" strokeWidth="1.2" />
        </pattern>
        <pattern id="hs-col-bedrock-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(-45)">
          <line x1="0" y1="0" x2="0" y2="6" stroke="rgba(255,255,255,0.22)" strokeWidth="1.2" />
          <line x1="0" y1="0" x2="6" y2="0" stroke="rgba(0,0,0,0.22)" strokeWidth="1" />
        </pattern>
      </defs>

      {hasWater ? (
        <g>
          <rect x={BAR_X} y={3} width={BAR_W} height={11} rx={2} fill="#2c7bb6" fillOpacity={0.78} />
          <path
            d={`M ${BAR_X + 3} 8 Q ${BAR_X + 12} 5 ${BAR_X + 21} 8 T ${BAR_X + 39} 8 T ${BAR_X + 57} 8 T ${BAR_X + 69} 8`}
            fill="none"
            stroke="rgba(255,255,255,0.75)"
            strokeWidth={1.1}
          />
          <text x={LABEL_X} y={11.5} className="hs-col-water-label">
            {t('inspect.surfaceBand')}
          </text>
        </g>
      ) : null}

      {viewModel.layers.map((layer, idx) => {
        const pos = positions[idx]!;
        const satClamped = Math.max(0, Math.min(1, layer.satMean));
        const fillW = layer.isBedrock ? 0 : satClamped * BAR_W;
        const minX = BAR_X + Math.max(0, Math.min(1, layer.satMin)) * BAR_W;
        const maxX = BAR_X + Math.max(0, Math.min(1, layer.satMax)) * BAR_W;
        const midY = pos.y + pos.h * 0.5;
        const showWhisker = viewModel.isArea && !layer.isBedrock && maxX - minX >= 2;
        return (
          <g key={layer.index}>
            <rect x={BAR_X} y={pos.y} width={BAR_W} height={pos.h} fill={layer.hexColor} stroke="#f8f7f3" strokeWidth={0.8} />
            {layer.isFracturedRock ? (
              <rect x={BAR_X} y={pos.y} width={BAR_W} height={pos.h} fill="url(#hs-col-rock-hatch)" />
            ) : null}
            {layer.isBedrock ? (
              <rect x={BAR_X} y={pos.y} width={BAR_W} height={pos.h} fill="url(#hs-col-bedrock-hatch)" />
            ) : null}
            {fillW > 0.5 ? (
              <rect
                x={BAR_X}
                y={pos.y + 0.5}
                width={fillW}
                height={Math.max(1, pos.h - 1)}
                fill="#166088"
                fillOpacity={satClamped >= 0.95 ? 0.68 : 0.45}
              />
            ) : null}
            {showWhisker ? (
              <g className="hs-col-whisker">
                <line x1={minX} y1={midY} x2={maxX} y2={midY} stroke="#ffffff" strokeWidth={2.2} strokeOpacity={0.85} />
                <line x1={minX} y1={midY} x2={maxX} y2={midY} stroke="#104b6b" strokeWidth={1.2} />
                <line x1={minX} y1={midY - 3} x2={minX} y2={midY + 3} stroke="#104b6b" strokeWidth={1.2} />
                <line x1={maxX} y1={midY - 3} x2={maxX} y2={midY + 3} stroke="#104b6b" strokeWidth={1.2} />
              </g>
            ) : null}
            <text x={LABEL_X} y={midY + 3.2} className="hs-col-depth-txt">
              {layer.topDepthLabel}
            </text>
            <text x={LABEL_X + 27} y={midY + 3.2} className="hs-col-mat-txt">
              {layer.materialName.length > 17 ? `${layer.materialName.slice(0, 16)}…` : layer.materialName}
            </text>
            {layer.satPctLabel ? (
              <text x={PCT_X} y={midY + 3.2} textAnchor="end" className="hs-col-pct-txt">
                {layer.satPctLabel}
              </text>
            ) : null}
          </g>
        );
      })}

      <rect
        x={BAR_X}
        y={startY}
        width={BAR_W}
        height={stackHeight}
        fill="none"
        stroke="#8d8a80"
        strokeWidth={1}
      />

      {gwY !== null ? (
        <g>
          <line
            x1={BAR_X - 2}
            y1={gwY}
            x2={BAR_X + BAR_W + 2}
            y2={gwY}
            stroke="#0e5a82"
            strokeWidth={1.6}
            strokeDasharray="4 2"
          />
          <line
            x1={BAR_X + BAR_W + 2}
            y1={gwY}
            x2={SVG_W - 2}
            y2={gwY}
            stroke="#0e5a82"
            strokeOpacity={0.35}
            strokeWidth={1}
            strokeDasharray="3 3"
          />
          <rect
            x={BAR_X + 3}
            y={Math.max(startY + 1, gwY - 10)}
            width={BAR_W - 6}
            height={10}
            rx={2}
            fill="#f8f7f3"
            fillOpacity={0.93}
          />
          <text
            x={BAR_X + BAR_W * 0.5}
            y={Math.max(startY + 8.5, gwY - 2.2)}
            textAnchor="middle"
            className="hs-col-gw-label"
          >
            {t('inspect.groundwaterLine')}
          </text>
        </g>
      ) : null}
    </svg>
  );
}
