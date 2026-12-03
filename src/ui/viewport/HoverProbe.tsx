import { type MapLayerMode } from '../../core/inspect/columnTypes';
import { type Locale, type Translator } from '../../i18n/i18n';
import { type SurfaceProbeSample } from '../../renderer/rendererContracts';
import { formatHoverProbeText } from '../inspector/columnViewModel';
import { type HoverProbeTarget } from '../inspector/useColumnSelection';

export interface HoverProbeProps {
  readonly locale: Locale;
  readonly t: Translator;
  readonly target: HoverProbeTarget | null;
  readonly sample: SurfaceProbeSample | null;
  readonly mapLayer: MapLayerMode;
}

const TOOLTIP_MAX_W = 290;
const TOOLTIP_OFFSET_X = 14;
const TOOLTIP_OFFSET_Y = 16;

/**
 * Lightweight pointer-following tooltip shown after 350 ms stationary hover in navigate mode.
 * Reads live flow & moisture directly from main-thread renderer buffers (0 Worker messages).
 */
export function HoverProbe(props: HoverProbeProps) {
  const { locale, t, target, sample, mapLayer } = props;
  if (!target || !sample) return null;

  const text = formatHoverProbeText(sample, mapLayer, locale, t);
  const flipX = target.localX + TOOLTIP_OFFSET_X + TOOLTIP_MAX_W > target.viewportW - 10;
  const left = flipX
    ? Math.max(8, target.localX - TOOLTIP_OFFSET_X - Math.min(TOOLTIP_MAX_W, target.localX))
    : Math.max(8, target.localX + TOOLTIP_OFFSET_X);
  const flipY = target.localY + TOOLTIP_OFFSET_Y + 38 > target.viewportH - 10;
  const top = flipY ? Math.max(8, target.localY - 38) : Math.max(8, target.localY + TOOLTIP_OFFSET_Y);

  return (
    <div
      className="hs-float-card hs-hover-probe"
      style={{ left: `${Math.round(left)}px`, top: `${Math.round(top)}px` }}
      role="status"
      aria-live="off"
      data-testid="hover-probe"
    >
      {text}
    </div>
  );
}
