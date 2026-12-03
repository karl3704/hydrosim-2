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
        ctrl.setEditorTool(pre.editorTool);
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

  const startModule = useCallback((moduleId: TutorialModuleId) => {
    setMenuOpen(false);
    dismissStartHint();
    lastAppliedStepKeyRef.current = null;
    setTutorialState((prev) => startTutorialModule(prev, moduleId, evalCtxRef.current));
  }, [dismissStartHint]);

  const restartAll = useCallback(() => {
    setMenuOpen(false);
    dismissStartHint();
    lastAppliedStepKeyRef.current = null;
    const fresh = resetTutorialState();
    setTutorialState(startTutorialModule(fresh, 'basics', evalCtxRef.current));
  }, [dismissStartHint]);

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
