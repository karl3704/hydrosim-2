import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  createTranslator,
  loadInitialLocale,
  persistLocale,
  type Locale,
} from '../i18n/i18n';
import { getPresetMeta, listPresets } from '../presets/presetRegistry';
import { triggerJsonDownload } from './domHelpers';
import { detectInitialQualityPreset } from './formatters';
import { HelpSheet } from './help/HelpSheet';
import { useHelpNavigation } from './help/useHelpNavigation';
import { useCanvasPointer } from './useCanvasPointer';
import { useColumnSelection } from './inspector/useColumnSelection';
import { ControlSidebar, type SidebarTabId } from './panels/ControlSidebar';
import { PresetConfirmBar } from './PresetConfirmBar';
import { TopBar } from './panels/TopBar';
import { buildScenarioFilename } from './scenarioOverlay';
import { type SimUiState } from './simController';
import { TutorialMenu } from './tutorial/TutorialMenu';
import { TutorialOverlay } from './tutorial/TutorialOverlay';
import { useTutorialController } from './tutorial/useTutorialController';
import { usePresetSwitch } from './usePresetSwitch';
import { useSimShell } from './useSimShell';
import { ViewportOverlays } from './ViewportOverlays';

export function App() {
  const [locale, setLocale] = useState<Locale>(() => loadInitialLocale());
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() =>
    typeof window === 'undefined' ? false : window.innerWidth >= 1280,
  );
  const [initialQuality] = useState(() => detectInitialQualityPreset());
  const { simState, canvasRef, viewportRef, controllerRef } = useSimShell(initialQuality);
  const [showStartHint, setShowStartHint] = useState<boolean>(true);
  const [activeTab, setActiveTab] = useState<SidebarTabId>('scenarios');
  const [roiDetailsOpen, setRoiDetailsOpen] = useState<boolean>(false);
  const [forceExpandHydrograph, setForceExpandHydrograph] = useState<boolean>(false);

  const presets = useMemo(() => listPresets(), []);
  const t = useMemo(() => createTranslator(locale), [locale]);

  useEffect(() => {
    if (typeof document !== 'undefined') document.documentElement.lang = locale;
    persistLocale(locale);
  }, [locale]);

  const isEditing = simState.editor.activeTool !== 'navigate';
  const columnSelection = useColumnSelection({
    controllerRef,
    canvasRef,
    isNavigateMode: !isEditing,
    hasSelection: simState.inspectionRect !== null,
  });

  const pointer = useCanvasPointer(controllerRef, canvasRef, columnSelection);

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

  const presetSwitch = usePresetSwitch(controllerRef, handleExportJson);
  const { pendingPresetId } = presetSwitch;

  const handleTogglePlayPause = useCallback(() => {
    setShowStartHint(false);
    controllerRef.current?.togglePlayPause();
  }, []);

  const handleChangeTab = useCallback((tab: SidebarTabId) => {
    setActiveTab(tab);
    controllerRef.current?.notifySidebarTab(tab);
  }, []);

  const help = useHelpNavigation({ setSidebarOpen, changeTab: handleChangeTab });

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
    loadPresetDirect: presetSwitch.loadDirect,
  });

  const scenarioTitle = simState.activeScenario ? simState.activeScenario.name[locale] : null;
  const pendingPresetName = pendingPresetId ? (getPresetMeta(pendingPresetId)?.name[locale] ?? pendingPresetId) : null;

  return (
    <div className="hs-shell">
      <TopBar
        locale={locale} t={t}
        scenarioTitle={scenarioTitle} running={simState.running} loading={simState.loading}
        speedMultiplier={simState.speedMultiplier}
        sidebarOpen={sidebarOpen} hasScenario={simState.activeScenario !== null}
        tutorialActive={tutorial.tutorialState.activeModule !== null || tutorial.menuOpen}
        onToggleSidebar={() => setSidebarOpen((open) => !open)}
        onOpenMapTab={help.openMapTab} onOpenHelp={help.openHelp}
        onTogglePlayPause={handleTogglePlayPause}
        onStepOnce={() => { setShowStartHint(false); controllerRef.current?.stepOnce(); }}
        onReset={() => controllerRef.current?.resetScenario()}
        onChangeSpeed={(speed) => controllerRef.current?.setSpeedMultiplier(speed)}
        onResetCamera={() => controllerRef.current?.focusTerrain()}
        onOpenTutorial={tutorial.openMenu}
        onChangeLocale={setLocale}
      />

      {pendingPresetName ? (
        <PresetConfirmBar
          t={t} presetName={pendingPresetName} onSaveAndSwitch={presetSwitch.saveAndSwitch}
          onDiscard={presetSwitch.discardAndSwitch} onCancel={presetSwitch.cancel}
        />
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
          snowInitMm={simState.snowInitMm} drainageMmPerHr={simState.drainageMmPerHr} activeTab={activeTab} roiDetailsOpen={roiDetailsOpen}
          onChangeTab={handleChangeTab} onToggleRoiDetails={setRoiDetailsOpen}
          onSelectPreset={presetSwitch.select}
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
          onChangeDrainageMmPerHr={(mm) => controllerRef.current?.setDrainageMmPerHr(mm)}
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
            onPointerDown={pointer.onPointerDown} onPointerMove={pointer.onPointerMove}
            onPointerUp={pointer.onPointerUp} onPointerCancel={pointer.onPointerUp} onPointerLeave={pointer.onPointerLeave}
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

      <HelpSheet
        open={help.helpOpen} t={t} onClose={help.closeHelp} onLocate={help.locate}
        onStartTour={() => { help.closeHelp(); tutorial.openMenu(); }}
      />

      <TutorialMenu
        open={tutorial.menuOpen} t={t} state={tutorial.tutorialState}
        onStartModule={tutorial.startModule} onRestartAll={tutorial.restartAll} onClose={tutorial.closeMenu}
      />
    </div>
  );
}
