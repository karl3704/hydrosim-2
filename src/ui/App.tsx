import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import {
  createTranslator,
  loadInitialLocale,
  persistLocale,
  type Locale,
} from '../i18n/i18n';
import { DEFAULT_PRESET_ID, getPresetMeta, listPresets, type PresetId } from '../presets/presetRegistry';
import { SceneManager } from '../renderer/sceneManager';
import { createSimWorkerClient } from '../worker/workerClient';
import { pointerEventToNdc, triggerJsonDownload } from './domHelpers';
import { detectInitialQualityPreset } from './formatters';
import { useColumnSelection } from './inspector/useColumnSelection';
import { ControlSidebar, type SidebarTabId } from './panels/ControlSidebar';
import { TopBar } from './panels/TopBar';
import { buildScenarioFilename } from './scenarioOverlay';
import { SimController, type SimUiState } from './simController';
import { createInitialUiState } from './simControllerState';
import { TutorialMenu } from './tutorial/TutorialMenu';
import { TutorialOverlay } from './tutorial/TutorialOverlay';
import { useTutorialController } from './tutorial/useTutorialController';
import { ViewportOverlays } from './ViewportOverlays';

export function App() {
  const [locale, setLocale] = useState<Locale>(() => loadInitialLocale());
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() =>
    typeof window === 'undefined' ? false : window.innerWidth >= 1280,
  );
  const [initialQuality] = useState(() => detectInitialQualityPreset());
  const [simState, setSimState] = useState<SimUiState>(() => createInitialUiState(initialQuality));
  const [showStartHint, setShowStartHint] = useState<boolean>(true);
  const [pendingPresetId, setPendingPresetId] = useState<PresetId | null>(null);
  const [activeTab, setActiveTab] = useState<SidebarTabId>('scenarios');
  const [roiDetailsOpen, setRoiDetailsOpen] = useState<boolean>(false);
  const [forceExpandHydrograph, setForceExpandHydrograph] = useState<boolean>(false);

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
    const sceneManager = new SceneManager({ initialQuality, autoStartLoop: true });
    const controller = new SimController({
      workerClient,
      renderer: sceneManager,
      initialQuality,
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
  }, [initialQuality]);

  const isEditing = simState.editor.activeTool !== 'navigate';
  const columnSelection = useColumnSelection({
    controllerRef,
    canvasRef,
    isNavigateMode: !isEditing,
    hasSelection: simState.inspectionRect !== null,
  });

  const handlePointerDown = useCallback((event: PointerEvent<HTMLCanvasElement>) => {
    if (columnSelection.onCanvasPointerDown(event)) return;
    const controller = controllerRef.current;
    const canvas = canvasRef.current;
    if (!controller || !canvas || event.button !== 0) return;
    if (controller.getState().editor.activeTool === 'navigate') return;
    const ndc = pointerEventToNdc(event, canvas);
    if (!ndc) return;
    controller.beginCanvasStroke(ndc[0], ndc[1], event.altKey);
  }, [columnSelection]);

  const handlePointerMove = useCallback((event: PointerEvent<HTMLCanvasElement>) => {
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
  }, [columnSelection]);

  const handlePointerUp = useCallback((event: PointerEvent<HTMLCanvasElement>) => {
    columnSelection.onCanvasPointerUp(event);
    controllerRef.current?.endCanvasStroke();
  }, [columnSelection]);

  const handlePointerLeave = useCallback(() => {
    columnSelection.onCanvasPointerLeave();
    controllerRef.current?.clearPointerHover();
  }, [columnSelection]);

  const sampleSurface = useCallback(
    (x: number, y: number) => controllerRef.current?.sampleSurfaceAtCell(x, y) ?? null,
    [],
  );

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
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    const st = ctrl.getState();
    if (st.hasManualEdits && id !== st.activePresetId) {
      setPendingPresetId(id);
      return;
    }
    setPendingPresetId(null);
    ctrl.loadPreset(id);
  }, []);

  const handleConfirmDiscardPreset = useCallback(() => {
    if (!pendingPresetId) return;
    const target = pendingPresetId;
    setPendingPresetId(null);
    controllerRef.current?.loadPreset(target);
  }, [pendingPresetId]);

  const handleSaveAndSwitchPreset = useCallback(() => {
    if (!pendingPresetId) return;
    handleExportJson();
    const target = pendingPresetId;
    setPendingPresetId(null);
    controllerRef.current?.loadPreset(target);
  }, [pendingPresetId, handleExportJson]);

  const handleTogglePlayPause = useCallback(() => {
    setShowStartHint(false);
    controllerRef.current?.togglePlayPause();
  }, []);

  const handleChangeTab = useCallback((tab: SidebarTabId) => {
    setActiveTab(tab);
    controllerRef.current?.notifySidebarTab(tab);
  }, []);

  const loadPresetDirect = useCallback((id: PresetId) => {
    setPendingPresetId(null);
    controllerRef.current?.loadPreset(id);
  }, []);

  const dismissStartHint = useCallback(() => setShowStartHint(false), []);
  const handleChangeMapLayer = useCallback((mode: SimUiState['mapLayer']) => {
    controllerRef.current?.setMapLayer(mode);
  }, []);

  const tutorial = useTutorialController({
    controllerRef,
    simState,
    activeTab,
    setSidebarOpen,
    setActiveTab,
    setRoiDetailsOpen,
    setForceExpandHydrograph,
    dismissStartHint,
    loadPresetDirect,
  });

  const scenarioTitle = simState.activeScenario ? simState.activeScenario.name[locale] : null;
  const pendingPresetName = pendingPresetId ? (getPresetMeta(pendingPresetId)?.name[locale] ?? pendingPresetId) : null;

  return (
    <div className="hs-shell">
      <TopBar
        locale={locale} t={t} presets={presets} activePresetId={simState.activePresetId}
        scenarioTitle={scenarioTitle} running={simState.running} loading={simState.loading}
        speedMultiplier={simState.speedMultiplier}
        sidebarOpen={sidebarOpen} hasScenario={simState.activeScenario !== null}
        tutorialActive={tutorial.tutorialState.activeModule !== null || tutorial.menuOpen}
        onToggleSidebar={() => setSidebarOpen((open) => !open)} onSelectPreset={handleSelectPreset}
        onTogglePlayPause={handleTogglePlayPause}
        onStepOnce={() => { setShowStartHint(false); controllerRef.current?.stepOnce(); }}
        onReset={() => controllerRef.current?.resetScenario()}
        onChangeSpeed={(speed) => controllerRef.current?.setSpeedMultiplier(speed)}
        onResetCamera={() => controllerRef.current?.focusTerrain()}
        onOpenTutorial={tutorial.openMenu}
        onChangeLocale={setLocale}
      />

      {pendingPresetName ? (
        <div className="hs-confirm-bar" role="alertdialog" aria-label={t('panel.confirmSwitch.title', { name: pendingPresetName })}>
          <span>{t('panel.confirmSwitch.title', { name: pendingPresetName })}</span>
          <div className="hs-confirm-actions">
            <button type="button" className="hs-btn hs-btn-compact hs-btn-primary" onClick={handleSaveAndSwitchPreset}>
              {t('panel.confirmSwitch.save')}
            </button>
            <button type="button" className="hs-btn hs-btn-compact" onClick={handleConfirmDiscardPreset}>
              {t('panel.confirmSwitch.discard')}
            </button>
            <button type="button" className="hs-btn hs-btn-compact hs-btn-ghost" onClick={() => setPendingPresetId(null)}>
              {t('action.cancel')}
            </button>
          </div>
        </div>
      ) : null}

      <div
        className="hs-workspace"
        onScroll={(ev) => {
          if (ev.currentTarget.scrollTop !== 0) ev.currentTarget.scrollTop = 0;
          if (ev.currentTarget.scrollLeft !== 0) ev.currentTarget.scrollLeft = 0;
        }}
      >
        {sidebarOpen ? (
          <div
            className="hs-sidebar-backdrop"
            aria-hidden="true"
            onClick={() => setSidebarOpen(false)}
          />
        ) : null}

        <ControlSidebar
          open={sidebarOpen} locale={locale} t={t} presets={presets}
          activePresetId={simState.activePresetId} activeScenario={simState.activeScenario}
          quality={simState.quality} season={simState.season} ramWarning={simState.ramWarning}
          editorConfig={simState.editor} hyetograph={simState.hyetograph}
          simTimeSec={simState.telemetry?.simTimeSec ?? 0} running={simState.running}
          boundaryCount={simState.boundaryCount} barrierCount={simState.barrierCount}
          hasManualEdits={simState.hasManualEdits} v2={simState.v2}
          baselineRecord={simState.baselineRecord} roiReturnPeriodMode={simState.roiReturnPeriodMode}
          budgetCapEur={simState.budgetCapEur}
          snowInitMm={simState.snowInitMm} activeTab={activeTab} roiDetailsOpen={roiDetailsOpen}
          onChangeTab={handleChangeTab} onToggleRoiDetails={setRoiDetailsOpen}
          onSelectPreset={handleSelectPreset}
          onSelectQuality={(q) => controllerRef.current?.setQuality(q)}
          onSelectSeason={(s) => controllerRef.current?.setSeason(s)}
          onExportJson={handleExportJson} onImportJsonFile={handleImportJsonFile}
          onImportLidarDem={(dem, opts) => controllerRef.current?.loadLidarDem(dem, opts)}
          onLidarImportError={(err) => controllerRef.current?.reportLidarImportError(err)}
          onCreateNewMap={(spec) => controllerRef.current?.createNewMap(spec)}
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
          onHoverDefence={(id) => controllerRef.current?.setHighlightedDefence(id)}
          onFocusBuilding={(id) => controllerRef.current?.focusBuilding(id)}
          onCaptureBaseline={() => controllerRef.current?.captureDamageBaseline()}
          onClearBaseline={() => controllerRef.current?.clearDamageBaseline()}
          onChangeRoiReturnPeriod={(mode) => controllerRef.current?.setRoiReturnPeriod(mode)}
        />

        <main ref={viewportRef} data-tutorial-id="scene" className="hs-viewport" aria-label={t('app.subtitle')}>
          <canvas
            ref={canvasRef} data-tutorial-id="camera"
            className={`hs-canvas ${isEditing ? 'hs-canvas-edit' : columnSelection.areaSelectMode ? 'hs-canvas-select-area' : ''}`}
            onPointerDown={handlePointerDown} onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp} onPointerCancel={handlePointerUp} onPointerLeave={handlePointerLeave}
          />

          <ViewportOverlays
            locale={locale} t={t} simState={simState}
            showStartHint={showStartHint && tutorial.tutorialState.activeModule === null}
            forceExpandHydrograph={forceExpandHydrograph}
            areaSelectMode={columnSelection.areaSelectMode}
            hoverProbe={columnSelection.hoverProbe}
            sampleSurface={sampleSurface}
            onChangeMapLayer={handleChangeMapLayer}
            onToggleAreaSelect={columnSelection.toggleAreaSelectMode}
            onCloseInspector={columnSelection.closeInspector}
            onExitEditorTool={() => controllerRef.current?.setEditorTool('navigate')}
            onDismissNotice={() => controllerRef.current?.clearNotice()}
            onDismissStartHint={dismissStartHint}
            onQuickStart={handleTogglePlayPause}
          />
        </main>
      </div>

      <TutorialOverlay
        t={t} state={tutorial.tutorialState} onNext={tutorial.nextStep} onSkip={tutorial.skipStep}
        onEndModule={tutorial.endModule} onStartModule={tutorial.startModule}
        onOpenMenu={tutorial.openMenu} onDismissComplete={tutorial.dismissComplete}
      />

      <TutorialMenu
        open={tutorial.menuOpen} t={t} state={tutorial.tutorialState}
        onStartModule={tutorial.startModule} onRestartAll={tutorial.restartAll} onClose={tutorial.closeMenu}
      />
    </div>
  );
}
