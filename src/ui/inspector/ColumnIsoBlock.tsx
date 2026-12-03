import { ISO_FRAME, sideFaceMatrix, topFaceMatrix, topFacePoints, type IsoColumnLayout } from './columnIsoGeometry';
import { type ColumnInspectorViewModel } from './columnViewModel';
import { soilPatternId } from './soilColors';

export type ColumnHoverId = string | null;

export interface ColumnIsoBlockProps {
  readonly viewModel: ColumnInspectorViewModel;
  readonly layout: IsoColumnLayout;
  readonly hoverId: ColumnHoverId;
  readonly onHover: (id: ColumnHoverId) => void;
}

const { blockX: X, faceW: W, ox: OX, oy: OY } = ISO_FRAME;

/** Grass blades along the front-top edge ("sod"), precomputed once. */
const SOD_BLADES = (() => {
  let d = '';
  for (let i = 1; i < W; i += 2.6) {
    const h = 2.2 + ((i * 7) % 5) * 0.45;
    const lean = ((i * 13) % 3) - 1;
    d += `M${(X + i).toFixed(1)} 0 l${(lean * 0.6).toFixed(1)} ${(-h).toFixed(1)} `;
  }
  return d;
})();

function topFill(vm: ColumnInspectorViewModel): string {
  const topMat = vm.layers[0]?.materialId;
  switch (vm.topKind) {
    case 'grass': return 'url(#hs-top-grass)';
    case 'crop': return 'url(#hs-top-crop)';
    case 'snow': return '#f3f6f9';
    default: return topMat !== undefined ? `url(#${soilPatternId(topMat)})` : '#8f6b47';
  }
}

function satScale(v: number): string {
  return `scaleY(${Math.max(0, Math.min(1, v)).toFixed(3)})`;
}

/**
 * Oblique pseudo-3D soil block: textured front & side faces per layer, pore-water fill rising from
 * the bottom of each layer (saturation), a grass/asphalt/snow top and a translucent flood prism.
 * Soft shading uses cheap linear gradients only (no SVG filters) for Pi-5 friendly redraws.
 */
export function ColumnIsoBlock({ viewModel: vm, layout, hoverId, onHover }: ColumnIsoBlockProps) {
  const { bands, yGround, yBottom, waterPx } = layout;
  const yTopAll = yGround - waterPx;
  const sideM = sideFaceMatrix();
  const hasSod = vm.topKind === 'grass' || vm.topKind === 'crop';
  const silhouette =
    `M${X} ${yTopAll} H${X + W} V${yBottom} H${X} Z ` +
    `M${X + W} ${yTopAll} l${OX} ${-OY} V${yBottom - OY} l${-OX} ${OY} ` +
    `M${X} ${yTopAll} l${OX} ${-OY} H${X + W + OX}`;

  return (
    <g className="hs-iso-block">
      <ellipse cx={X + (W + OX) / 2 + 2} cy={yBottom - OY / 2 + 2} rx={(W + OX) / 2 + 8} ry={7} fill="url(#hs-iso-shadow)" />

      {vm.layers.map((layer, i) => {
        const b = bands[i]!;
        const h = b.yBottom - b.yTop;
        const fill = `url(#${soilPatternId(layer.materialId)})`;
        const showSat = !layer.isBedrock && !layer.isSealed && layer.satMean > 0.005;
        const id = `layer:${layer.index}`;
        const satRect = (width: number) => (
          <rect x={0} y={b.yTop} width={width} height={h} className="hs-iso-sat" fill="url(#hs-iso-water-fill)"
            style={{ transform: satScale(layer.satMean) }} />
        );
        return (
          <g key={layer.index} className={`hs-iso-layer ${hoverId === id ? 'is-hover' : ''}`}
            onPointerEnter={() => onHover(id)} aria-label={`${layer.materialName}, ${layer.thicknessLabel}`}>
            <rect x={X} y={b.yTop} width={W} height={h} fill={fill} />
            {showSat ? <g transform={`translate(${X} 0)`}>{satRect(W)}</g> : null}
            <g transform={sideM}>
              <rect x={0} y={b.yTop} width={OX} height={h} fill={fill} />
              {showSat ? satRect(OX) : null}
            </g>
            {i > 0 ? (
              <path d={`M${X} ${b.yTop} H${X + W} l${OX} ${-OY}`} fill="none" stroke="#fffdf7" strokeOpacity={0.45} strokeWidth={0.7} />
            ) : null}
          </g>
        );
      })}

      {/* Soft daylight shading: lit front, shaded side. */}
      <rect x={X} y={yGround} width={W} height={yBottom - yGround} fill="url(#hs-iso-front-light)" pointerEvents="none" />
      <g transform={sideM} pointerEvents="none">
        <rect x={0} y={yGround} width={OX} height={yBottom - yGround} fill="url(#hs-iso-side-shade)" />
      </g>

      {vm.isArea
        ? vm.layers.map((layer, i) => {
            const b = bands[i]!;
            const h = b.yBottom - b.yTop;
            const yA = b.yBottom - Math.max(0, Math.min(1, layer.satMax)) * h;
            const yB = b.yBottom - Math.max(0, Math.min(1, layer.satMin)) * h;
            if (layer.isBedrock || layer.isSealed || yB - yA < 2) return null;
            const wx = X + W - 6;
            return (
              <path key={`w${layer.index}`} className="hs-iso-whisker" pointerEvents="none"
                d={`M${wx} ${yA} V${yB} M${wx - 2.5} ${yA} h5 M${wx - 2.5} ${yB} h5`} />
            );
          })
        : null}

      <g className={`hs-iso-top ${hoverId === 'surface' ? 'is-hover' : ''}`} onPointerEnter={() => onHover('surface')}>
        <g transform={topFaceMatrix(yGround)}>
          <rect x={0} y={0} width={W} height={OY} fill={topFill(vm)} />
          <rect x={0} y={0} width={W} height={OY} fill="#ffffff" fillOpacity={0.14} />
        </g>
        {hasSod ? (
          <>
            <rect x={X} y={yGround} width={W} height={2.6} fill="#5b7a34" fillOpacity={0.85} />
            <g transform={sideM}><rect x={0} y={yGround} width={OX} height={2.6} fill="#46602a" fillOpacity={0.85} /></g>
            <path d={SOD_BLADES} transform={`translate(0 ${yGround + 0.6})`} stroke="#4f7a2a" strokeWidth={0.7} strokeLinecap="round" />
          </>
        ) : null}
        {vm.topKind === 'snow' ? <rect x={X} y={yGround} width={W} height={2.4} fill="#f3f6f9" /> : null}
      </g>

      {waterPx > 0 ? (
        <g className={`hs-iso-water ${hoverId === 'water' ? 'is-hover' : ''}`} onPointerEnter={() => onHover('water')}>
          <g transform={sideM}><rect x={0} y={yTopAll} width={OX} height={waterPx} fill="#2a6fae" fillOpacity={0.5} /></g>
          <rect x={X} y={yTopAll} width={W} height={waterPx} fill="#3b8bd0" fillOpacity={0.46} />
          <polygon points={topFacePoints(yTopAll)} fill="#8cc3ec" fillOpacity={0.72} />
          <path d={`M${X + 12} ${yTopAll - 3.5} q5 -1.6 10 0 t10 0 M${X + 34} ${yTopAll - 7} q5 -1.6 10 0 t10 0`}
            fill="none" stroke="#ffffff" strokeOpacity={0.75} strokeWidth={0.8} strokeLinecap="round" />
          <line x1={X} y1={yTopAll} x2={X + W} y2={yTopAll} stroke="#e8f4fc" strokeWidth={0.9} />
        </g>
      ) : null}

      <path d={silhouette} fill="none" stroke="#3a342b" strokeOpacity={0.5} strokeWidth={0.8} strokeLinejoin="round" pointerEvents="none" />

      {vm.layers.map((layer, i) => {
        if (hoverId !== `layer:${layer.index}`) return null;
        const b = bands[i]!;
        return (
          <path key="hl" pointerEvents="none" className="hs-iso-highlight"
            d={`M${X} ${b.yTop} H${X + W} l${OX} ${-OY} V${b.yBottom - OY} l${-OX} ${OY} H${X} Z M${X + W} ${b.yTop} V${b.yBottom}`} />
        );
      })}
    </g>
  );
}
