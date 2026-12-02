import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import {
  createTranslator,
  loadInitialLocale,
  persistLocale,
  type Locale,
} from '../i18n/i18n';
import { DEFAULT_PRESET_ID, listPresets, type PresetId } from '../presets/presetRegistry';
import { SceneManager } from '../renderer/sceneManager';
import { createSimWorkerClient } from '../worker/workerClient';
import { ControlSidebar } from './panels/ControlSidebar';
import { TelemetryHud } from './panels/TelemetryHud';
import { TopBar } from './panels/TopBar';
import { buildScenarioFilename } from './scenarioOverlay';
import { SimController, type SimUiState } from './simController';
import { createInitialUiState } from './simControllerState';

function triggerJsonDownload(filename: string, json: string): void {
  const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

function pointerEventToNdc(
  event: PointerEvent<HTMLCanvasElement>,
  canvas: HTMLCanvasElement,
): readonly [number, number] | null {
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const ndcX = ((event.clientX - rect.left) / rect.width) * 2 - 1;
  const ndcY = -(((event.clientY - rect.top) / rect.height) * 2 - 1);
  return [ndcX, ndcY];
}

export function App() {
  const [locale, setLocale] = useState<Locale>(() => loadInitialLocale());
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() =>
    typeof window === 'undefined' ? false : window.innerWidth >= 1360,
  );
  const [simState, setSimState] = useState<SimUiState>(() => createInitialUiState('pi5'));

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const controllerRef = useRef<SimController | null>(null);

  const presets = useMemo(() => listPresets(), []);
  const t = useMemo(() => createTranslator(locale), [locale]);

  useEffect(() => {
    if (typeof document !== 'undefined') document.documentElement.lang = locale;
    persistLocale(locale);
  }, [locale]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const viewport = viewportRef.current;
    if (!canvas || !viewport) return;

    const workerClient = createSimWorkerClient();
    const sceneManager = new SceneManager({ initialQuality: 'pi5', autoStartLoop: true });
    const controller = new SimController({
      workerClient,
      renderer: sceneManager,
      initialQuality: 'pi5',
    });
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
  }, []);

  const handlePointerDown = useCallback((event: PointerEvent<HTMLCanvasElement>) => {
    const controller = controllerRef.current;
    const canvas = canvasRef.current;
    if (!controller || !canvas || event.button !== 0) return;
    if (controller.getState().editor.activeTool === 'navigate') return;
    const ndc = pointerEventToNdc(event, canvas);
    if (!ndc) return;
    controller.beginCanvasStroke(ndc[0], ndc[1], event.altKey);
  }, []);

  const handlePointerMove = useCallback((event: PointerEvent<HTMLCanvasElement>) => {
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
  }, []);

  const handlePointerUp = useCallback(() => {
    controllerRef.current?.endCanvasStroke();
  }, []);

  const handlePointerLeave = useCallback(() => {
    controllerRef.current?.clearPointerHover();
  }, []);

  const handleExportJson = useCallback(() => {
    const res = controllerRef.current?.exportScenarioJson(true);
    if (!res) return;
    triggerJsonDownload(buildScenarioFilename(res.scenario.id), res.json);
  }, []);

  const handleImportJsonFile = useCallback((file: File) => {
    void file.text().then(
      (text) => { controllerRef.current?.importScenarioJson(text); },
      () => { controllerRef.current?.importScenarioJson(''); },
    );
  }, []);

  const handleSelectPreset = useCallback((id: PresetId) => {
    controllerRef.current?.loadPreset(id);
  }, []);

  const scenarioTitle = simState.activeScenario ? simState.activeScenario.name[locale] : null;
  const isEditing = simState.editor.activeTool !== 'navigate';

  return (
    <div className="hs-shell">
      <TopBar
        locale={locale} t={t} presets={presets} activePresetId={simState.activePresetId}
        scenarioTitle={scenarioTitle} running={simState.running} loading={simState.loading}
        speedMultiplier={simState.speedMultiplier} sidebarOpen={sidebarOpen} hasScenario={simState.activeScenario !== null}
        onToggleSidebar={() => setSidebarOpen((open) => !open)} onSelectPreset={handleSelectPreset}
        onTogglePlayPause={() => controllerRef.current?.togglePlayPause()}
        onStepOnce={() => controllerRef.current?.stepOnce()}
        onReset={() => controllerRef.current?.resetScenario()}
        onChangeSpeed={(speed) => controllerRef.current?.setSpeedMultiplier(speed)}
        onResetCamera={() => controllerRef.current?.focusTerrain()} onChangeLocale={setLocale}
      />

      <div className="hs-workspace">
        <ControlSidebar
          open={sidebarOpen} locale={locale} t={t} presets={presets}
          activePresetId={simState.activePresetId} activeScenario={simState.activeScenario}
          quality={simState.quality} season={simState.season} ramWarning={simState.ramWarning}
          editorConfig={simState.editor} hyetograph={simState.hyetograph}
          simTimeSec={simState.telemetry?.simTimeSec ?? 0}
          boundaryCount={simState.boundaryCount} barrierCount={simState.barrierCount}
          hasManualEdits={simState.hasManualEdits} v2={simState.v2}
          baselineRecord={simState.baselineRecord} roiReturnPeriodMode={simState.roiReturnPeriodMode}
          budgetCapEur={simState.budgetCapEur}
          snowInitMm={simState.snowInitMm} onSelectPreset={handleSelectPreset}
          onSelectQuality={(q) => controllerRef.current?.setQuality(q)}
          onSelectSeason={(s) => controllerRef.current?.setSeason(s)}
          onExportJson={handleExportJson} onImportJsonFile={handleImportJsonFile}
          onSelectEditorTool={(tool) => controllerRef.current?.setEditorTool(tool)}
          onUpdateEditorConfig={(patch) => controllerRef.current?.updateEditorConfig(patch)}
          onChangeSoilLayer={(idx, patch) => controllerRef.current?.setEditorSoilLayer(idx, patch)}
          onApplySoilPreset={(pid) => controllerRef.current?.applyEditorSoilPreset(pid)}
          onChangeHyetograph={(h) => controllerRef.current?.setHyetograph(h)}
          onChangeBudgetCap={(cap) => controllerRef.current?.setBudgetCap(cap)}
          onChangeSnowInitMm={(mm) => controllerRef.current?.setSnowInitMm(mm)}
          onToggleMobileBarrier={(id, dep) => controllerRef.current?.toggleMobileBarrier(id, dep)}
          onRemoveDefence={(id) => controllerRef.current?.removeDefence(id)}
          onRemoveBuilding={(id) => controllerRef.current?.removeBuilding(id)}
          onCaptureBaseline={() => controllerRef.current?.captureDamageBaseline()}
          onClearBaseline={() => controllerRef.current?.clearDamageBaseline()}
          onChangeRoiReturnPeriod={(mode) => controllerRef.current?.setRoiReturnPeriod(mode)}
        />

        <main ref={viewportRef} className="hs-viewport" aria-label={t('app.subtitle')}>
          <canvas
            ref={canvasRef} className={`hs-canvas ${isEditing ? 'hs-canvas-edit' : ''}`}
            onPointerDown={handlePointerDown} onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp} onPointerCancel={handlePointerUp} onPointerLeave={handlePointerLeave}
          />

          {simState.webglError ? (
            <div className="hs-webgl-fallback" role="alert">
              <p>{t('error.webglUnavailable', { reason: simState.webglError })}</p>
            </div>
          ) : null}

          <TelemetryHud
            locale={locale} t={t} loading={simState.loading} running={simState.running}
            telemetry={simState.telemetry} v2={simState.v2}
            gaugeSpecs={simState.activeScenario?.gauges ?? []} gaugePeaks={simState.gaugePeaks}
            hydrograph={simState.hydrograph} hoveredCell={simState.hoveredCell}
            curtainExaggeration={simState.curtainExaggeration}
            activeEditorTool={simState.editor.activeTool}
            gaugePendingStart={simState.editor.gaugePendingStart}
            defencePendingStart={simState.editor.defencePendingStart}
            defenceKind={simState.editor.defenceKind} barrierErase={simState.editor.barrierErase}
            notice={simState.notice}
            onExitEditorTool={() => controllerRef.current?.setEditorTool('navigate')}
            onDismissNotice={() => controllerRef.current?.clearNotice()}
          />
        </main>
      </div>
    </div>
  );
}
