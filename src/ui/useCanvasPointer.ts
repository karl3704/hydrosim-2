import { useCallback, type PointerEvent, type RefObject } from 'react';
import { pointerEventToNdc } from './domHelpers';
import { type useColumnSelection } from './inspector/useColumnSelection';
import { type SimController } from './simController';

export interface CanvasPointerHandlers {
  readonly onPointerDown: (event: PointerEvent<HTMLCanvasElement>) => void;
  readonly onPointerMove: (event: PointerEvent<HTMLCanvasElement>) => void;
  readonly onPointerUp: (event: PointerEvent<HTMLCanvasElement>) => void;
  readonly onPointerLeave: () => void;
}

/** Routes canvas pointer events to the column inspector first, then to editor strokes / hover probing. */
export function useCanvasPointer(
  controllerRef: RefObject<SimController | null>,
  canvasRef: RefObject<HTMLCanvasElement | null>,
  columnSelection: ReturnType<typeof useColumnSelection>,
): CanvasPointerHandlers {
  const onPointerDown = useCallback((event: PointerEvent<HTMLCanvasElement>) => {
    if (columnSelection.onCanvasPointerDown(event)) return;
    const controller = controllerRef.current;
    const canvas = canvasRef.current;
    if (!controller || !canvas || event.button !== 0) return;
    if (controller.getState().editor.activeTool === 'navigate') return;
    const ndc = pointerEventToNdc(event, canvas);
    if (!ndc) return;
    controller.beginCanvasStroke(ndc[0], ndc[1], event.altKey);
  }, [columnSelection, controllerRef, canvasRef]);

  const onPointerMove = useCallback((event: PointerEvent<HTMLCanvasElement>) => {
    if (columnSelection.onCanvasPointerMove(event)) return;
    const controller = controllerRef.current;
    const canvas = canvasRef.current;
    if (!controller || !canvas) return;
    const ndc = pointerEventToNdc(event, canvas);
    if (!ndc) return;
    if ((event.buttons & 1) !== 0 && controller.getState().editor.activeTool !== 'navigate') {
      controller.continueCanvasStroke(ndc[0], ndc[1], event.altKey);
    } else {
      controller.handlePointerHover(ndc[0], ndc[1]);
    }
  }, [columnSelection, controllerRef, canvasRef]);

  const onPointerUp = useCallback((event: PointerEvent<HTMLCanvasElement>) => {
    columnSelection.onCanvasPointerUp(event);
    controllerRef.current?.endCanvasStroke();
  }, [columnSelection, controllerRef]);

  const onPointerLeave = useCallback(() => {
    columnSelection.onCanvasPointerLeave();
    controllerRef.current?.clearPointerHover();
  }, [columnSelection, controllerRef]);

  return { onPointerDown, onPointerMove, onPointerUp, onPointerLeave };
}
