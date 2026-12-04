import { useEffect, useRef, useState, type MutableRefObject, type RefObject } from 'react';
import { DEFAULT_PRESET_ID } from '../presets/presetRegistry';
import { SceneManager } from '../renderer/sceneManager';
import { type QualityPresetId } from '../renderer/rendererContracts';
import { createSimWorkerClient } from '../worker/workerClient';
import { SimController, type SimUiState } from './simController';
import { createInitialUiState } from './simControllerState';

export interface SimShell {
  readonly simState: SimUiState;
  readonly canvasRef: RefObject<HTMLCanvasElement | null>;
  readonly viewportRef: RefObject<HTMLDivElement | null>;
  readonly controllerRef: MutableRefObject<SimController | null>;
}

/** Creates the Worker + renderer + SimController once per canvas and mirrors its UI state into React. */
export function useSimShell(initialQuality: QualityPresetId): SimShell {
  const [simState, setSimState] = useState<SimUiState>(() => createInitialUiState(initialQuality));
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const controllerRef = useRef<SimController | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const viewport = viewportRef.current;
    if (!canvas || !viewport) return;

    const workerClient = createSimWorkerClient();
    const sceneManager = new SceneManager({ initialQuality, autoStartLoop: true });
    const controller = new SimController({ workerClient, renderer: sceneManager, initialQuality });
    controllerRef.current = controller;

    const unsubscribe = controller.subscribe((next) => setSimState(next));
    controller.mountCanvas(canvas);
    controller.resizeViewport(viewport.clientWidth || 800, viewport.clientHeight || 600);
    controller.loadPreset(DEFAULT_PRESET_ID);
    setSimState(controller.getState());

    const syncResize = (): void => {
      const rect = viewport.getBoundingClientRect();
      controller.resizeViewport(Math.floor(rect.width), Math.floor(rect.height));
    };

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => syncResize());
      resizeObserver.observe(viewport);
    }
    window.addEventListener('resize', syncResize);

    return () => {
      window.removeEventListener('resize', syncResize);
      resizeObserver?.disconnect();
      unsubscribe();
      controller.dispose();
      controllerRef.current = null;
    };
  }, [initialQuality]);

  return { simState, canvasRef, viewportRef, controllerRef };
}
