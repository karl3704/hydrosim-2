import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { type PresetId } from '../../presets/presetRegistry';
import { type SimController, type SimUiState } from '../simController';
import {
  advanceTutorialStep,
  applyTutorialEvent,
  dismissTutorialCompletion,
  exitTutorialModule,
  getActiveTutorialStep,
  loadTutorialState,
  resetTutorialState,
  saveTutorialState,
  startTutorialModule,
} from './tutorialState';
import { subscribeOpenDataTutorialStage } from './tutorialUiEvents';
import { getTutorialModuleSpec } from './tutorialSteps';
import {
  type TutorialEvalContext,
  type TutorialModuleId,
  type TutorialPersistedState,
  type TutorialSidebarTabId,
} from './tutorialTypes';

export interface UseTutorialControllerOptions {
  readonly controllerRef: RefObject<SimController | null>;
  readonly simState: SimUiState;
  readonly activeTab: TutorialSidebarTabId;
  readonly setSidebarOpen: (open: boolean) => void;
  readonly setActiveTab: (tab: TutorialSidebarTabId) => void;
  readonly setRoiDetailsOpen: (open: boolean) => void;
  readonly setForceExpandHydrograph: (expand: boolean) => void;
  readonly dismissStartHint: () => void;
  readonly loadPresetDirect: (id: PresetId) => void;
}

function buildEvalContext(simState: SimUiState, activeTab: TutorialSidebarTabId): TutorialEvalContext {
  const mobile = simState.v2?.defences.find((d) => d.kind === 'mobile_barrier');
  return {
    activePresetId: simState.activePresetId,
    activeTab,
    running: simState.running,
    mobileBarrierDeployed: mobile ? mobile.deployed : true,
  };
}

/**
 * React hook bridging SimController's TutorialEvents to the persisted tutorial state machine
 * and applying step prerequisites cleanly once per step activation.
 */
export function useTutorialController(options: UseTutorialControllerOptions) {
  const {
    controllerRef,
    simState,
    activeTab,
    setSidebarOpen,
    setActiveTab,
    setRoiDetailsOpen,
    setForceExpandHydrograph,
    dismissStartHint,
    loadPresetDirect,
  } = options;

  const [tutorialState, setTutorialState] = useState<TutorialPersistedState>(() => loadTutorialState());
  const [menuOpen, setMenuOpen] = useState<boolean>(false);

  const evalCtxRef = useRef<TutorialEvalContext>(buildEvalContext(simState, activeTab));
  evalCtxRef.current = buildEvalContext(simState, activeTab);

  const lastAppliedStepKeyRef = useRef<string | null>(null);

  // Tracks whether a pointer is held so tool-switch prerequisites never cut a running paint stroke.
  const pointerDownRef = useRef(false);
  useEffect(() => {
    const down = () => { pointerDownRef.current = true; };
    const up = () => { pointerDownRef.current = false; };
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', up, true);
    return () => {
      window.removeEventListener('pointerdown', down, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', up, true);
    };
  }, []);

  useEffect(() => {
    saveTutorialState(tutorialState);
  }, [tutorialState]);

  // Subscribe to SimController tutorial events once controller is mounted (re-check on frame/scenario load)
  const hasScenario = simState.activeScenario !== null;
  useEffect(() => {
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    return ctrl.subscribeTutorialEvents((event) => {
      setTutorialState((prev) => applyTutorialEvent(prev, event, evalCtxRef.current));
    });
  }, [controllerRef, hasScenario]);

  // Stages of the online-map dialog (module 6) arrive over the UI bus, not from the SimController.
  useEffect(() => subscribeOpenDataTutorialStage((stage) => {
    setTutorialState((prev) => applyTutorialEvent(prev, { type: 'opendata', stage }, evalCtxRef.current));
  }), []);

  const activeStep = getActiveTutorialStep(tutorialState);

  // Apply step prerequisites once per (module, stepIndex)
  useEffect(() => {
    if (!activeStep) {
      lastAppliedStepKeyRef.current = null;
      setForceExpandHydrograph(false);
      return;
    }
    const stepKey = `${activeStep.module}:${tutorialState.stepIndex}:${activeStep.id}`;
    if (lastAppliedStepKeyRef.current === stepKey) return;
    lastAppliedStepKeyRef.current = stepKey;

    dismissStartHint();
    const pre = activeStep.prerequisite;
    const ctrl = controllerRef.current;
    setForceExpandHydrograph(Boolean(pre?.expandHydrograph));
    if (!pre) return;

    if (pre.openSidebar) setSidebarOpen(true);
    if (pre.tab) setActiveTab(pre.tab);
    if (pre.openRoiDetails) setRoiDetailsOpen(true);
    if (ctrl) {
      if (pre.preset && ctrl.getState().activePresetId !== pre.preset) {
        loadPresetDirect(pre.preset);
      }
      if (pre.paused && ctrl.getState().running) {
        ctrl.setRunning(false);
      }
      if (pre.speed !== undefined && ctrl.getState().speedMultiplier !== pre.speed) {
        ctrl.setSpeedMultiplier(pre.speed);
      }
      if (pre.editorTool && ctrl.getState().editor.activeTool !== pre.editorTool) {
        const tool = pre.editorTool;
        const applyTool = () => {
          const c = controllerRef.current;
          if (c && c.getState().editor.activeTool !== tool) c.setEditorTool(tool);
        };
        // Defer until the current stroke ends (the advancing brush dab fires mid-drag).
        if (pointerDownRef.current) window.addEventListener('pointerup', applyTool, { once: true, capture: true });
        else applyTool();
      }
    }
  }, [
    activeStep,
    tutorialState.stepIndex,
    controllerRef,
    dismissStartHint,
    loadPresetDirect,
    setActiveTab,
    setForceExpandHydrograph,
    setRoiDetailsOpen,
    setSidebarOpen,
  ]);

  // Restart from t = 0 when the module's scenario is already loaded mid-run (edits are kept by Reset).
  const rewindModuleScenario = useCallback((moduleId: TutorialModuleId) => {
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    const st = ctrl.getState();
    const simTimeSec = st.telemetry?.simTimeSec ?? 0;
    if (st.activePresetId !== getTutorialModuleSpec(moduleId).presetId || !(simTimeSec > 0)) return;
    if (st.running) ctrl.setRunning(false);
    ctrl.resetScenario();
  }, [controllerRef]);

  const startModule = useCallback((moduleId: TutorialModuleId) => {
    setMenuOpen(false);
    dismissStartHint();
    lastAppliedStepKeyRef.current = null;
    rewindModuleScenario(moduleId);
    setTutorialState((prev) => startTutorialModule(prev, moduleId, evalCtxRef.current));
  }, [dismissStartHint, rewindModuleScenario]);

  const restartAll = useCallback(() => {
    setMenuOpen(false);
    dismissStartHint();
    lastAppliedStepKeyRef.current = null;
    rewindModuleScenario('basics');
    const fresh = resetTutorialState();
    setTutorialState(startTutorialModule(fresh, 'basics', evalCtxRef.current));
  }, [dismissStartHint, rewindModuleScenario]);

  const nextStep = useCallback(() => {
    setTutorialState((prev) => advanceTutorialStep(prev, evalCtxRef.current));
  }, []);

  const skipStep = useCallback(() => {
    setTutorialState((prev) => advanceTutorialStep(prev, evalCtxRef.current));
  }, []);

  const endModule = useCallback(() => {
    setTutorialState((prev) => exitTutorialModule(prev));
  }, []);

  const dismissComplete = useCallback(() => {
    setTutorialState((prev) => dismissTutorialCompletion(prev));
  }, []);

  return {
    tutorialState,
    activeStep,
    menuOpen,
    openMenu: () => setMenuOpen(true),
    closeMenu: () => setMenuOpen(false),
    startModule,
    restartAll,
    nextStep,
    skipStep,
    endModule,
    dismissComplete,
  };
}
