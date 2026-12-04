import { useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { type DomainEdgeMode } from '../../core/state/domainTypes';
import { type Translator } from '../../i18n/i18n';
import { polygonArea, simplifyStroke, type PolygonPoint } from '../../io/polygonMask';
import { paintOutlineOverlay, paintRelief, type ReliefSource } from './outlinePadDraw';

export type OutlineDrawMode = 'whole' | 'freehand' | 'corners';

export interface OutlinePadProps {
  readonly t: Translator;
  /** Width / length of the map (sets the pad's aspect ratio). */
  readonly aspect: number;
  readonly relief: ReliefSource | null;
  /** Normalized outline ([0..1]², y = north→south) or null = whole rectangle. */
  readonly outline: readonly PolygonPoint[] | null;
  readonly edge: DomainEdgeMode;
  readonly onChange: (outline: readonly PolygonPoint[] | null) => void;
  readonly onEdgeChange: (edge: DomainEdgeMode) => void;
}

const PAD_MAX_W = 440;
const PAD_MAX_H = 250;
const CLOSE_RADIUS = 0.035;
/** Shapes smaller than 2 % of the rectangle are almost always slips of the hand. */
const MIN_AREA_FRACTION = 0.02;

function padSize(aspect: number): readonly [number, number] {
  const a = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  return a >= PAD_MAX_W / PAD_MAX_H ? [PAD_MAX_W, Math.round(PAD_MAX_W / a)] : [Math.round(PAD_MAX_H * a), PAD_MAX_H];
}

/** "Shape of the map": keep the rectangle, draw freehand, or click corners — on a relief preview. */
export function OutlinePad(props: OutlinePadProps) {
  const { t, aspect, relief, outline, edge, onChange, onEdgeChange } = props;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const strokeRef = useRef<PolygonPoint[] | null>(null);
  const [mode, setMode] = useState<OutlineDrawMode>(outline ? 'corners' : 'whole');
  const [draft, setDraft] = useState<PolygonPoint[]>([]);
  const [w, h] = padSize(aspect);
  const reliefImage = useMemo(() => {
    if (!relief || typeof ImageData === 'undefined') return null;
    const img = new ImageData(w, h);
    paintRelief(img, relief);
    return img;
  }, [relief, w, h]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    if (reliefImage) ctx.putImageData(reliefImage, 0, 0);
    else { ctx.fillStyle = '#ece7dc'; ctx.fillRect(0, 0, w, h); }
    paintOutlineOverlay(ctx, w, h, { outline, draft, closingHint: mode === 'corners' && draft.length >= 3 });
  }, [reliefImage, outline, draft, mode, w, h]);

  const toUv = (ev: PointerEvent<HTMLCanvasElement>): PolygonPoint => {
    const r = ev.currentTarget.getBoundingClientRect();
    const u = Math.min(1, Math.max(0, (ev.clientX - r.left) / Math.max(1, r.width)));
    const v = Math.min(1, Math.max(0, (ev.clientY - r.top) / Math.max(1, r.height)));
    return [u, v];
  };

  const commit = (pts: readonly PolygonPoint[]): void => {
    setDraft([]);
    if (pts.length >= 3 && Math.abs(polygonArea(pts)) >= MIN_AREA_FRACTION) onChange(pts);
  };

  const switchMode = (next: OutlineDrawMode): void => {
    setMode(next); setDraft([]); strokeRef.current = null;
    if (next === 'whole') onChange(null);
  };

  const onPointerDown = (ev: PointerEvent<HTMLCanvasElement>): void => {
    if (ev.button !== 0 || mode === 'whole') return;
    const p = toUv(ev);
    if (mode === 'freehand') {
      try { ev.currentTarget.setPointerCapture(ev.pointerId); } catch { /* pen/touch without capture support */ }
      strokeRef.current = [p]; setDraft([p]);
      return;
    }
    const first = draft[0];
    if (first && draft.length >= 3 && Math.hypot(p[0] - first[0], (p[1] - first[1]) / aspect) < CLOSE_RADIUS) { commit(draft); return; }
    setDraft([...draft, p]);
  };

  const onPointerMove = (ev: PointerEvent<HTMLCanvasElement>): void => {
    const stroke = strokeRef.current;
    if (!stroke) return;
    stroke.push(toUv(ev));
    if (stroke.length % 3 === 0) setDraft([...stroke]);
  };

  const onPointerUp = (ev: PointerEvent<HTMLCanvasElement>): void => {
    const stroke = strokeRef.current;
    if (!stroke) return;
    strokeRef.current = null;
    if (ev.currentTarget.hasPointerCapture(ev.pointerId)) ev.currentTarget.releasePointerCapture(ev.pointerId);
    commit(simplifyStroke(stroke, 0.004, 0.0025));
  };

  const coverage = outline ? Math.round(Math.min(1, Math.abs(polygonArea(outline))) * 100) : 100;
  const modes: readonly OutlineDrawMode[] = ['whole', 'freehand', 'corners'];

  return (
    <div className="hs-outline">
      <div className="hs-outline-modes" role="radiogroup" aria-label={t('panel.outline.label')}>
        {modes.map((m) => (
          <button key={m} type="button" role="radio" aria-checked={mode === m}
            className={`hs-btn hs-btn-compact ${mode === m ? 'hs-btn-active' : ''}`} onClick={() => switchMode(m)}>
            {t(`panel.outline.mode.${m}`)}
          </button>
        ))}
      </div>
      <canvas ref={canvasRef} className={`hs-outline-canvas ${mode !== 'whole' ? 'is-drawing' : ''}`}
        style={{ width: `${w}px`, maxWidth: '100%', height: 'auto' }} aria-label={t('panel.outline.canvasAria')}
        onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
        onDoubleClick={() => { if (mode === 'corners' && draft.length >= 3) commit(draft); }} />
      <div className="hs-outline-row">
        <p className="hs-helper-text">
          {mode === 'whole' ? t('panel.outline.hint.whole') : draft.length > 0 && mode === 'corners'
            ? t('panel.outline.hint.closing') : outline && draft.length === 0 ? t('panel.outline.hint.done') : t(`panel.outline.hint.${mode}`)}
        </p>
        {mode === 'corners' && draft.length > 0 ? (
          <button type="button" className="hs-btn hs-btn-compact" onClick={() => setDraft(draft.slice(0, -1))}>{t('panel.outline.undo')}</button>
        ) : null}
        {outline ? (
          <button type="button" className="hs-btn hs-btn-compact" onClick={() => { onChange(null); setDraft([]); }}>{t('panel.outline.clear')}</button>
        ) : null}
      </div>
      {outline ? (
        <fieldset className="hs-outline-edge">
          <legend className="hs-newmap-label">{t('panel.outline.edgeLabel', { pct: coverage })}</legend>
          {(['outfall', 'wall'] as const).map((e) => (
            <label key={e} className="hs-outline-edge-option">
              <input type="radio" name="hs-outline-edge" checked={edge === e} onChange={() => onEdgeChange(e)} />
              <span><strong>{t(`panel.outline.edge.${e}`)}</strong> — {t(`panel.outline.edge.${e}.hint`)}</span>
            </label>
          ))}
        </fieldset>
      ) : null}
    </div>
  );
}
