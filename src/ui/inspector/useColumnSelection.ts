import { useCallback, useEffect, useRef, useState, type PointerEvent, type RefObject } from 'react';
import { type ColumnRect } from '../../core/inspect/columnTypes';
import { pointerEventToNdc } from '../domHelpers';
import { type SimController } from '../simController';

const CLICK_DRAG_THRESHOLD_PX = 4;
const HOVER_DWELL_MS = 350;

export interface HoverProbeTarget {
  readonly cellX: number;
  readonly cellY: number;
  readonly localX: number;
  readonly localY: number;
  readonly viewportW: number;
  readonly viewportH: number;
}

export interface UseColumnSelectionOptions {
  readonly controllerRef: RefObject<SimController | null>;
  readonly canvasRef: RefObject<HTMLCanvasElement | null>;
  readonly isNavigateMode: boolean;
  readonly hasSelection: boolean;
}

export interface UseColumnSelectionResult {
  readonly areaSelectMode: boolean;
  readonly hoverProbe: HoverProbeTarget | null;
  readonly toggleAreaSelectMode: () => void;
  readonly closeInspector: () => void;
  readonly onCanvasPointerDown: (ev: PointerEvent<HTMLCanvasElement>) => boolean;
  readonly onCanvasPointerMove: (ev: PointerEvent<HTMLCanvasElement>) => boolean;
  readonly onCanvasPointerUp: (ev: PointerEvent<HTMLCanvasElement>) => void;
  readonly onCanvasPointerLeave: () => void;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

/**
 * Manages Column Inspector selection (short click < 4 px = 1 cell; Shift-drag or Area button = rectangle;
 * Esc closes) and 350 ms stationary HoverProbe dwell strictly in camera-navigate mode.
 */
export function useColumnSelection(opts: UseColumnSelectionOptions): UseColumnSelectionResult {
  const { controllerRef, canvasRef, isNavigateMode, hasSelection } = opts;
  const [areaSelectMode, setAreaSelectMode] = useState(false);
  const [hoverProbe, setHoverProbe] = useState<HoverProbeTarget | null>(null);

  const downPosRef = useRef<{ x: number; y: number } | null>(null);
  const areaAnchorRef = useRef<readonly [number, number] | null>(null);
  const areaCurrentRef = useRef<readonly [number, number] | null>(null);
  const dwellTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastMovePosRef = useRef<{ x: number; y: number } | null>(null);

  const clearDwellTimer = useCallback(() => {
    if (dwellTimerRef.current !== null) {
      clearTimeout(dwellTimerRef.current);
      dwellTimerRef.current = null;
    }
  }, []);

  const closeInspector = useCallback(() => {
    setAreaSelectMode(false);
    areaAnchorRef.current = null;
    areaCurrentRef.current = null;
    controllerRef.current?.setPrimaryOrbitEnabled(isNavigateMode);
    controllerRef.current?.setInspectionRect(null);
  }, [controllerRef, isNavigateMode]);

  const toggleAreaSelectMode = useCallback(() => {
    setAreaSelectMode((prev) => {
      const next = !prev;
      if (!next) {
        areaAnchorRef.current = null;
        areaCurrentRef.current = null;
        controllerRef.current?.setPrimaryOrbitEnabled(isNavigateMode);
      }
      return next;
    });
  }, [controllerRef, isNavigateMode]);

  // Clear hover probe & area-select mode when leaving navigate mode
  useEffect(() => {
    if (!isNavigateMode) {
      clearDwellTimer();
      setHoverProbe(null);
      setAreaSelectMode(false);
      areaAnchorRef.current = null;
      areaCurrentRef.current = null;
    }
  }, [isNavigateMode, clearDwellTimer]);

  // Esc closes Column Inspector or cancels Area Select mode
  useEffect(() => {
    if (typeof window === 'undefined' || (!hasSelection && !areaSelectMode)) return;
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (ev.key !== 'Escape' || isEditableTarget(ev.target)) return;
      closeInspector();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [hasSelection, areaSelectMode, closeInspector]);

  useEffect(() => () => clearDwellTimer(), [clearDwellTimer]);

  const onCanvasPointerDown = useCallback((ev: PointerEvent<HTMLCanvasElement>): boolean => {
    clearDwellTimer();
    setHoverProbe(null);
    const ctrl = controllerRef.current;
    const canvas = canvasRef.current;
    if (!ctrl || !canvas || !isNavigateMode || ev.button !== 0) return false;

    const ndc = pointerEventToNdc(ev, canvas);
    if (ev.shiftKey || areaSelectMode) {
      if (!ndc) return true;
      const cell = ctrl.raycastCellAtNdc(ndc[0], ndc[1]);
      if (!cell) return true;
      ctrl.setPrimaryOrbitEnabled(false);
      areaAnchorRef.current = cell;
      areaCurrentRef.current = cell;
      ctrl.previewSelectionRect({ x0: cell[0], y0: cell[1], x1: cell[0], y1: cell[1] });
      return true;
    }

    downPosRef.current = { x: ev.clientX, y: ev.clientY };
    return false;
  }, [controllerRef, canvasRef, isNavigateMode, areaSelectMode, clearDwellTimer]);

  const onCanvasPointerMove = useCallback((ev: PointerEvent<HTMLCanvasElement>): boolean => {
    const ctrl = controllerRef.current;
    const canvas = canvasRef.current;
    if (!ctrl || !canvas || !isNavigateMode) return false;

    const ndc = pointerEventToNdc(ev, canvas);
    if (areaAnchorRef.current && (ev.buttons & 1) !== 0) {
      if (ndc) {
        const cell = ctrl.raycastCellAtNdc(ndc[0], ndc[1]);
        if (cell) {
          areaCurrentRef.current = cell;
          const a = areaAnchorRef.current;
          ctrl.previewSelectionRect({ x0: a[0], y0: a[1], x1: cell[0], y1: cell[1] });
        }
      }
      return true;
    }

    // Suppress hover probe while dragging camera
    if (ev.buttons !== 0) {
      clearDwellTimer();
      setHoverProbe(null);
      return false;
    }

    const prev = lastMovePosRef.current;
    if (prev && Math.hypot(ev.clientX - prev.x, ev.clientY - prev.y) < 1.5) return false;
    lastMovePosRef.current = { x: ev.clientX, y: ev.clientY };
    clearDwellTimer();
    setHoverProbe(null);

    if (!ndc) return false;
    const rect = canvas.getBoundingClientRect();
    const localX = ev.clientX - rect.left;
    const localY = ev.clientY - rect.top;
    const vw = rect.width;
    const vh = rect.height;
    const ndcX = ndc[0];
    const ndcY = ndc[1];
    dwellTimerRef.current = setTimeout(() => {
      dwellTimerRef.current = null;
      const c = controllerRef.current;
      if (!c || c.getState().editor.activeTool !== 'navigate') return;
      const hit = c.raycastCellAtNdc(ndcX, ndcY);
      if (hit) setHoverProbe({ cellX: hit[0], cellY: hit[1], localX, localY, viewportW: vw, viewportH: vh });
    }, HOVER_DWELL_MS);
    return false;
  }, [controllerRef, canvasRef, isNavigateMode, clearDwellTimer]);

  const onCanvasPointerUp = useCallback((ev: PointerEvent<HTMLCanvasElement>): void => {
    const ctrl = controllerRef.current;
    const canvas = canvasRef.current;
    if (!ctrl || !canvas || !isNavigateMode) {
      downPosRef.current = null;
      return;
    }
    if (areaAnchorRef.current) {
      const a = areaAnchorRef.current;
      const b = areaCurrentRef.current ?? a;
      const rect: ColumnRect = { x0: a[0], y0: a[1], x1: b[0], y1: b[1] };
      areaAnchorRef.current = null;
      areaCurrentRef.current = null;
      setAreaSelectMode(false);
      ctrl.setPrimaryOrbitEnabled(true);
      ctrl.setInspectionRect(rect);
      return;
    }
    const down = downPosRef.current;
    downPosRef.current = null;
    if (!down) return;
    if (Math.hypot(ev.clientX - down.x, ev.clientY - down.y) < CLICK_DRAG_THRESHOLD_PX) {
      const ndc = pointerEventToNdc(ev, canvas);
      if (!ndc) return;
      const cell = ctrl.raycastCellAtNdc(ndc[0], ndc[1]);
      if (cell) {
        ctrl.setInspectionRect({ x0: cell[0], y0: cell[1], x1: cell[0], y1: cell[1] });
      }
    }
  }, [controllerRef, canvasRef, isNavigateMode]);

  const onCanvasPointerLeave = useCallback(() => {
    clearDwellTimer();
    setHoverProbe(null);
    downPosRef.current = null;
    if (areaAnchorRef.current) {
      areaAnchorRef.current = null;
      areaCurrentRef.current = null;
      controllerRef.current?.setPrimaryOrbitEnabled(isNavigateMode);
      controllerRef.current?.previewSelectionRect(controllerRef.current.getState().inspectionRect);
    }
  }, [clearDwellTimer, controllerRef, isNavigateMode]);

  return {
    areaSelectMode,
    hoverProbe,
    toggleAreaSelectMode,
    closeInspector,
    onCanvasPointerDown,
    onCanvasPointerMove,
    onCanvasPointerUp,
    onCanvasPointerLeave,
  };
}
