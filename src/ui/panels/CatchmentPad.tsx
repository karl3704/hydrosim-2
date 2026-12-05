import { useEffect, useMemo, useRef, type PointerEvent } from 'react';
import { type Locale, type Translator } from '../../i18n/i18n';
import { paintCatchmentOverlay, paintOutletMarker, streamCellThreshold } from './catchmentPadDraw';
import { paintRelief, type ReliefSource } from './outlinePadDraw';
import { CatchmentOptions, fmtKm2 } from './CatchmentOptions';
import { type CatchmentTool, type OpenDataCatchmentState } from './useOpenDataCatchment';

export interface CatchmentPadProps {
  readonly t: Translator;
  readonly locale: Locale;
  readonly aspect: number;
  readonly relief: ReliefSource | null;
  readonly state: OpenDataCatchmentState;
  /** Goes back to the area step (a clipped catchment needs a larger download). */
  readonly onChangeArea?: () => void;
}

const PAD_MAX_W = 560;
const PAD_MAX_H = 320;

function padSize(aspect: number): readonly [number, number] {
  const a = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  return a >= PAD_MAX_W / PAD_MAX_H ? [PAD_MAX_W, Math.round(PAD_MAX_W / a)] : [Math.round(PAD_MAX_H * a), PAD_MAX_H];
}

/** "Catchment of a stream": click the stream to get everything that drains to it, then refine. */
export function CatchmentPad(props: CatchmentPadProps) {
  const { t, locale, aspect, relief, state, onChangeArea } = props;
  const { flow, mask, outlet, partition, tool } = state;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const draggingRef = useRef(false);
  const [w, h] = padSize(aspect);

  const reliefImage = useMemo(() => {
    if (!relief || typeof ImageData === 'undefined') return null;
    const img = new ImageData(w, h);
    paintRelief(img, relief);
    return img;
  }, [relief, w, h]);

  const overlay = useMemo(() => {
    if (!flow || typeof document === 'undefined') return null;
    const off = document.createElement('canvas');
    off.width = flow.nx; off.height = flow.ny;
    const ctx = off.getContext('2d');
    if (!ctx) return null;
    const img = ctx.createImageData(flow.nx, flow.ny);
    const streamCells = streamCellThreshold(flow.nx, flow.ny, partition !== null, state.thresholdKm2, state.cellAreaKm2);
    const officialLabels = state.official.labels?.labels;
    paintCatchmentOverlay(img, { flow, mask, partition, streamCells, officialLabels: officialLabels?.length === flow.nx * flow.ny ? officialLabels : null });
    ctx.putImageData(img, 0, 0);
    return off;
  }, [flow, mask, partition, state.thresholdKm2, state.cellAreaKm2, state.official.labels]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    if (reliefImage) ctx.putImageData(reliefImage, 0, 0);
    else { ctx.fillStyle = '#ece7dc'; ctx.fillRect(0, 0, w, h); }
    if (overlay) { ctx.imageSmoothingEnabled = false; ctx.drawImage(overlay, 0, 0, w, h); }
    if (flow && outlet && outlet.mainExit >= 0) paintOutletMarker(ctx, w, h, flow, outlet.mainExit);
  }, [reliefImage, overlay, flow, outlet, w, h]);

  const toGrid = (ev: PointerEvent<HTMLCanvasElement>): readonly [number, number] | null => {
    if (!flow) return null;
    const r = ev.currentTarget.getBoundingClientRect();
    const u = Math.min(0.9999, Math.max(0, (ev.clientX - r.left) / Math.max(1, r.width)));
    const v = Math.min(0.9999, Math.max(0, (ev.clientY - r.top) / Math.max(1, r.height)));
    return [u * flow.nx, v * flow.ny];
  };

  const onPointerDown = (ev: PointerEvent<HTMLCanvasElement>): void => {
    const g = toGrid(ev);
    if (ev.button !== 0 || !g) return;
    if (tool === 'grow' || tool === 'shrink') {
      draggingRef.current = true;
      try { ev.currentTarget.setPointerCapture(ev.pointerId); } catch { /* touch without capture support */ }
    }
    state.pointAt(g[0], g[1], false);
  };
  const onPointerMove = (ev: PointerEvent<HTMLCanvasElement>): void => {
    const g = toGrid(ev);
    if (draggingRef.current && g) state.pointAt(g[0], g[1], true);
  };
  const onPointerUp = (ev: PointerEvent<HTMLCanvasElement>): void => {
    draggingRef.current = false;
    if (ev.currentTarget.hasPointerCapture(ev.pointerId)) ev.currentTarget.releasePointerCapture(ev.pointerId);
  };

  const tools: readonly CatchmentTool[] = state.subOn ? ['outlet', 'pieces', 'grow', 'shrink'] : ['outlet', 'grow', 'shrink'];
  const areaKm2 = outlet ? outlet.insideCells * state.cellAreaKm2 : 0;
  const hintKey = state.computing || !flow ? 'panel.catchment.computing'
    : !mask ? 'panel.catchment.hint.start' : state.notTouching ? 'panel.catchment.hint.notTouching' : `panel.catchment.hint.${tool}` as const;

  return (
    <div className="hs-outline hs-catchment">
      <div className="hs-outline-modes" role="radiogroup" aria-label={t('panel.catchment.toolsLabel')}>
        {tools.map((m) => (
          <button key={m} type="button" role="radio" aria-checked={tool === m} disabled={!flow || (m !== 'outlet' && m !== 'pieces' && !mask)}
            title={flow && !mask && m !== 'outlet' && m !== 'pieces' ? t('why.brushNeedsOutlet') : undefined}
            className={`hs-btn hs-btn-compact ${tool === m ? 'hs-btn-active' : ''}`} onClick={() => state.setTool(m)}>
            {t(`panel.catchment.tool.${m}`)}
          </button>
        ))}
      </div>
      <canvas ref={canvasRef} className="hs-outline-canvas is-drawing" data-tutorial-id="catchment-pad"
        style={{ width: `${w}px`, maxWidth: '100%', height: 'auto' }} aria-label={t('panel.catchment.canvasAria')}
        onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp} />
      <div className="hs-outline-row">
        <p className="hs-helper-text" aria-live="polite">{t(hintKey)}</p>
        {mask ? <button type="button" className="hs-btn hs-btn-compact" onClick={state.clear}>{t('panel.outline.clear')}</button> : null}
      </div>
      {outlet && mask ? (
        <p className="hs-catchment-summary">
          {t('panel.catchment.summary', { km2: fmtKm2(areaKm2, locale), pct: Math.round((100 * outlet.insideCells) / mask.length) })}
        </p>
      ) : null}
      {state.problem === 'too_small' ? (
        <div className="hs-banner hs-banner-warn" role="alert"><span>{t('panel.catchment.warn.tooSmall')}</span></div>
      ) : outlet && outlet.borderCells > 0 ? (
        <div className="hs-banner hs-banner-warn hs-banner-action" role="status">
          <span>{t(state.official.on && state.official.region === 'usa' && state.official.status === 'ready' ? 'panel.catchment.warn.border.official' : 'panel.catchment.warn.border')}</span>
          {onChangeArea ? <button type="button" className="hs-btn hs-btn-compact" onClick={onChangeArea}>{t('panel.catchment.biggerArea')}</button> : null}
        </div>
      ) : null}
      <CatchmentOptions t={t} locale={locale} state={state} />
    </div>
  );
}
