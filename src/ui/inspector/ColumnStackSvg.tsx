import { useMemo } from 'react';
import { type Locale, type Translator } from '../../i18n/i18n';
import { formatFixedLocale } from '../formatters';
import { ColumnIsoBlock, type ColumnHoverId } from './ColumnIsoBlock';
import { ISO_FRAME, layoutIsoColumn, type IsoColumnLayout } from './columnIsoGeometry';
import { type ColumnInspectorViewModel } from './columnViewModel';
import { formatDepthMShort } from './hoverProbeFormat';
import { SoilPatternDefs } from './soilPatterns';

export interface ColumnStackSvgProps {
  readonly t: Translator;
  readonly locale: Locale;
  readonly viewModel: ColumnInspectorViewModel;
  readonly trueScale: boolean;
  readonly hoverId: ColumnHoverId;
  readonly onHover: (id: ColumnHoverId) => void;
}

const { blockX: X, faceW: W, ox: OX, oy: OY, labelX: LX, scaleRightX: SX } = ISO_FRAME;
const MAX_NAME_CHARS = 26;

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

/** Static gradients shared by the block (soft light, side shade, pore water, ground shadow). */
function ShadingDefs() {
  return (
    <>
      <linearGradient id="hs-iso-front-light" x1="0" x2="1" y1="0" y2="0">
        <stop offset="0" stopColor="#ffffff" stopOpacity={0.16} />
        <stop offset="0.55" stopColor="#ffffff" stopOpacity={0} />
        <stop offset="1" stopColor="#000000" stopOpacity={0.07} />
      </linearGradient>
      <linearGradient id="hs-iso-side-shade" x1="0" x2="1" y1="0" y2="0">
        <stop offset="0" stopColor="#1b1712" stopOpacity={0.26} />
        <stop offset="1" stopColor="#1b1712" stopOpacity={0.38} />
      </linearGradient>
      <linearGradient id="hs-iso-water-fill" x1="0" x2="0" y1="0" y2="1">
        <stop offset="0" stopColor="#6fb4ec" stopOpacity={0.6} />
        <stop offset="0.08" stopColor="#3d8fd6" stopOpacity={0.36} />
        <stop offset="1" stopColor="#2367a8" stopOpacity={0.4} />
      </linearGradient>
      <radialGradient id="hs-iso-shadow">
        <stop offset="0" stopColor="#2a251d" stopOpacity={0.28} />
        <stop offset="1" stopColor="#2a251d" stopOpacity={0} />
      </radialGradient>
    </>
  );
}

interface MarkerProps {
  readonly y: number;
  readonly label: string;
  readonly depthLabel: string;
  readonly kind: 'gw' | 'perched' | 'rock';
  readonly pillAbove: boolean;
  readonly active: boolean;
  readonly onEnter: () => void;
}

/** Horizontal marker wrapping front + side face, with a pill name and its depth on the scale. */
function DepthMarker({ y, label, depthLabel, kind, pillAbove, active, onEnter }: MarkerProps) {
  const py = pillAbove ? y - 11.5 : y + 1.5;
  return (
    <g className={`hs-iso-marker is-${kind} ${active ? 'is-hover' : ''}`} onPointerEnter={onEnter}>
      <path className="hs-iso-marker-halo" d={`M${X - 2} ${y} H${X + W} l${OX} ${-OY}`} />
      <path className="hs-iso-marker-line" d={`M${X - 2} ${y} H${X + W} l${OX} ${-OY}`} />
      {kind !== 'rock' ? (
        <path className="hs-iso-marker-tri" d={`M${X + W + OX / 2 - 3.5} ${y - OY / 2 - 6} h7 l-3.5 5 Z`} />
      ) : null}
      <rect className="hs-iso-pill" x={X + 3} y={py} width={W - 6} height={10} rx={2.5} />
      <text className="hs-iso-pill-txt" x={X + W / 2} y={py + 7.4} textAnchor="middle">{truncate(label, 15)}</text>
      <text className="hs-iso-marker-depth" x={SX - 4} y={y + 2.8} textAnchor="end">{depthLabel}</text>
      <rect x={0} y={y - 5} width={X + W + OX} height={10} fill="transparent" />
    </g>
  );
}

function markerPlacement(layout: IsoColumnLayout): { readonly gwAbove: boolean; readonly rockAbove: boolean } {
  const { groundwaterY: gw, bedrockY: rock, yGround } = layout;
  const rockAbove = false;
  let gwAbove = gw !== null && gw - 18 >= yGround;
  if (gw !== null && rock !== null && gw > rock && gw - rock < 24) gwAbove = false;
  return { gwAbove, rockAbove };
}

/** Pseudo-3D soil column: depth scale (m) · textured block · water-table/rock markers · plain labels. */
export function ColumnStackSvg({ t, locale, viewModel: vm, trueScale, hoverId, onHover }: ColumnStackSvgProps) {
  const layout = useMemo(
    () =>
      layoutIsoColumn({
        layers: vm.layers,
        surfaceWaterDepthM: vm.surfaceWaterDepthM,
        groundwaterDepthM: vm.groundwaterDepthM,
        bedrockDepthM: vm.shallowRock ? vm.bedrockDepthM : null,
        hasSurfaceLabel: true,
        trueScale,
      }),
    [vm.layers, vm.surfaceWaterDepthM, vm.groundwaterDepthM, vm.bedrockDepthM, vm.shallowRock, trueScale],
  );
  const { gwAbove, rockAbove } = markerPlacement(layout);
  const markerYs = [layout.groundwaterY, layout.bedrockY].filter((y): y is number => y !== null);
  const ticks = layout.ticks.filter((tk) => markerYs.every((my) => Math.abs(my - tk.y) >= 9));
  const surfaceY = layout.surfaceLabelY;

  return (
    <svg className={`hs-col-svg ${trueScale ? 'is-true-scale' : ''}`} viewBox={`0 0 ${ISO_FRAME.width} ${layout.height}`}
      role="img" aria-label={t('inspect.svgAria')} onPointerLeave={() => onHover(null)} data-testid="soil-column-svg">
      <defs>
        <SoilPatternDefs materialKey={vm.materialKey} />
        <ShadingDefs />
      </defs>

      <g className={`hs-iso-scale ${hoverId === 'scale' ? 'is-hover' : ''}`} onPointerEnter={() => onHover('scale')}>
        <rect x={0} y={layout.yGround - 4} width={SX + 2} height={layout.yBottom - layout.yGround + 8} fill="transparent" />
        <line x1={SX} y1={layout.yGround} x2={SX} y2={layout.yBottom} className="hs-iso-scale-axis" />
        {ticks.map((tk) => (
          <g key={tk.depthM}>
            <line x1={SX - 3} y1={tk.y} x2={SX} y2={tk.y} className="hs-iso-scale-axis" />
            <text x={SX - 4} y={tk.y + 2.8} textAnchor="end" className="hs-iso-scale-txt">
              {`${formatFixedLocale(tk.depthM, Number.isInteger(tk.depthM) ? 0 : 1, locale)} m`}
            </text>
          </g>
        ))}
      </g>

      <ColumnIsoBlock viewModel={vm} layout={layout} hoverId={hoverId} onHover={onHover} />

      {layout.bedrockY !== null ? (
        <DepthMarker y={layout.bedrockY} kind="rock" label={t('inspect.shallowRock')} pillAbove={rockAbove}
          depthLabel={formatDepthMShort(vm.bedrockDepthM ?? 0, locale)} active={hoverId === 'rock'} onEnter={() => onHover('rock')} />
      ) : null}
      {layout.groundwaterY !== null ? (
        <DepthMarker y={layout.groundwaterY} kind={vm.isPerched ? 'perched' : 'gw'} pillAbove={gwAbove}
          label={t(vm.isPerched ? 'inspect.perchedLine' : 'inspect.groundwaterLine')}
          depthLabel={vm.groundwaterLabel} active={hoverId === 'gw'} onEnter={() => onHover('gw')} />
      ) : null}

      {surfaceY !== null ? (
        <g className="hs-iso-label" onPointerEnter={() => onHover(vm.surfaceWaterLabel ? 'water' : 'surface')}>
          <path className="hs-iso-leader" d={`M${X + W + OX * 0.6} ${layout.yGround - OY * 0.6 - layout.waterPx} L${LX - 4} ${surfaceY - 3}`} />
          <text x={LX} y={surfaceY} className="hs-iso-name">{truncate(vm.topLabel, MAX_NAME_CHARS)}</text>
          {vm.surfaceWaterLabel ? (
            <text x={LX} y={surfaceY + 9.5} className="hs-iso-detail is-water">{vm.surfaceWaterLabel}</text>
          ) : null}
        </g>
      ) : null}

      {vm.layers.map((layer, i) => {
        const b = layout.bands[i]!;
        const ly = layout.labelY[i]!;
        const ay = (b.yTop + b.yBottom) / 2 - OY;
        const id = `layer:${layer.index}`;
        return (
          <g key={layer.index} className={`hs-iso-label ${hoverId === id ? 'is-hover' : ''}`} onPointerEnter={() => onHover(id)}>
            <rect x={LX - 6} y={ly - 9} width={ISO_FRAME.width - LX + 6} height={20} fill="transparent" />
            <path className="hs-iso-leader" d={`M${X + W + OX + 1.5} ${ay} L${X + W + OX + 4} ${ay} L${LX - 4} ${ly - 3}`} />
            <text x={LX} y={ly} className="hs-iso-name">{truncate(layer.materialName, MAX_NAME_CHARS)}</text>
            <text x={LX} y={ly + 9.5} className="hs-iso-detail">
              <tspan className="hs-iso-thick">{layer.thicknessLabel}</tspan>
              {` · ${layer.waterLabel}`}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
