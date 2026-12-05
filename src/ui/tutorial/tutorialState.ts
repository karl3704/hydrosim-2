import { VEG_TYPES } from '../../core/state/vegetationSpecs';
import { getStepsForModule } from './tutorialSteps';
import {
  TUTORIAL_MODULE_IDS,
  type TutorialAdvanceRule,
  type TutorialEvalContext,
  type TutorialEvent,
  type TutorialModuleId,
  type TutorialPersistedState,
  type TutorialStep,
} from './tutorialTypes';

export const TUTORIAL_STORAGE_KEY = 'hydrosim.tutorial.v1';

export interface TutorialStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

function getDefaultStorage(): TutorialStorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function isModuleId(value: unknown): value is TutorialModuleId {
  return typeof value === 'string' && (TUTORIAL_MODULE_IDS as readonly string[]).includes(value);
}

export function createDefaultTutorialState(): TutorialPersistedState {
  return {
    version: 1,
    completedModules: [],
    activeModule: null,
    stepIndex: 0,
    lastCompletedModule: null,
  };
}

/** Loads persisted tutorial state safely (handles missing/corrupt/restricted storage). */
export function loadTutorialState(storage: TutorialStorageLike | null = getDefaultStorage()): TutorialPersistedState {
  const fallback = createDefaultTutorialState();
  if (!storage) return fallback;
  try {
    const raw = storage.getItem(TUTORIAL_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return fallback;
    const rec = parsed as Record<string, unknown>;
    if (rec['version'] !== 1) return fallback;

    const completedRaw = Array.isArray(rec['completedModules']) ? rec['completedModules'] : [];
    const completedModules: TutorialModuleId[] = [];
    for (const item of completedRaw) {
      if (isModuleId(item) && !completedModules.includes(item)) completedModules.push(item);
    }

    const activeModule = isModuleId(rec['activeModule']) ? rec['activeModule'] : null;
    const stepsLen = activeModule ? getStepsForModule(activeModule).length : 0;
    const rawIdx = typeof rec['stepIndex'] === 'number' && Number.isInteger(rec['stepIndex']) ? rec['stepIndex'] : 0;
    const stepIndex = activeModule && stepsLen > 0 ? Math.max(0, Math.min(stepsLen - 1, rawIdx)) : 0;

    return {
      version: 1,
      completedModules,
      activeModule,
      stepIndex,
      lastCompletedModule: null,
    };
  } catch {
    return fallback;
  }
}

export function saveTutorialState(
  state: TutorialPersistedState,
  storage: TutorialStorageLike | null = getDefaultStorage(),
): void {
  if (!storage) return;
  try {
    const payload = {
      version: 1,
      completedModules: state.completedModules,
      activeModule: state.activeModule,
      stepIndex: state.stepIndex,
    };
    storage.setItem(TUTORIAL_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore restricted/quota storage errors (e.g., private browsing or sandboxed iframes)
  }
}

export function resetTutorialState(
  storage: TutorialStorageLike | null = getDefaultStorage(),
): TutorialPersistedState {
  const fresh = createDefaultTutorialState();
  saveTutorialState(fresh, storage);
  return fresh;
}

export function getActiveTutorialStep(state: TutorialPersistedState): TutorialStep | null {
  if (!state.activeModule) return null;
  const steps = getStepsForModule(state.activeModule);
  if (state.stepIndex < 0 || state.stepIndex >= steps.length) return null;
  return steps[state.stepIndex]!;
}

function resolveNextStepIndex(
  moduleId: TutorialModuleId,
  startIndex: number,
  ctx?: TutorialEvalContext,
): number {
  const steps = getStepsForModule(moduleId);
  let idx = Math.max(0, startIndex);
  while (idx < steps.length) {
    const step = steps[idx]!;
    if (!ctx || !step.skipIf || !step.skipIf(ctx)) return idx;
    idx++;
  }
  return steps.length;
}

function completeModule(state: TutorialPersistedState, moduleId: TutorialModuleId): TutorialPersistedState {
  const completedModules = state.completedModules.includes(moduleId)
    ? state.completedModules
    : [...state.completedModules, moduleId];
  return {
    version: 1,
    completedModules,
    activeModule: null,
    stepIndex: 0,
    lastCompletedModule: moduleId,
  };
}

export function startTutorialModule(
  state: TutorialPersistedState,
  moduleId: TutorialModuleId,
  ctx?: TutorialEvalContext,
): TutorialPersistedState {
  const steps = getStepsForModule(moduleId);
  const startIdx = resolveNextStepIndex(moduleId, 0, ctx);
  if (startIdx >= steps.length) {
    return completeModule(state, moduleId);
  }
  return {
    ...state,
    activeModule: moduleId,
    stepIndex: startIdx,
    lastCompletedModule: null,
  };
}

export function advanceTutorialStep(
  state: TutorialPersistedState,
  ctx?: TutorialEvalContext,
): TutorialPersistedState {
  if (!state.activeModule) return state;
  const steps = getStepsForModule(state.activeModule);
  const nextIdx = resolveNextStepIndex(state.activeModule, state.stepIndex + 1, ctx);
  if (nextIdx >= steps.length) {
    return completeModule(state, state.activeModule);
  }
  return {
    ...state,
    stepIndex: nextIdx,
    lastCompletedModule: null,
  };
}

export function exitTutorialModule(state: TutorialPersistedState): TutorialPersistedState {
  if (state.activeModule === null && state.lastCompletedModule === null) return state;
  return {
    ...state,
    activeModule: null,
    stepIndex: 0,
    lastCompletedModule: null,
  };
}

export function dismissTutorialCompletion(state: TutorialPersistedState): TutorialPersistedState {
  if (state.lastCompletedModule === null) return state;
  return { ...state, lastCompletedModule: null };
}

/** Pure declarative matcher between a step's `advanceOn` rule and a live `TutorialEvent`. */
export function matchesAdvanceRule(rule: TutorialAdvanceRule, event: TutorialEvent): boolean {
  if (rule === 'next') return false;
  switch (rule.type) {
    case 'camera_moved':
      return event.type === 'camera_moved';
    case 'run_state':
      return event.type === 'run_state' && event.running === rule.running;
    case 'sim_time_gte':
      return event.type === 'sim_time' && event.simTimeSec >= rule.sec;
    case 'phase':
      if (event.type !== 'phase') return false;
      return rule.phase === 'rising'
        ? event.phase === 'rising' || event.phase === 'peak'
        : event.phase === rule.phase;
    case 'reset':
      return event.type === 'reset';
    case 'tab':
      return event.type === 'tab' && event.tab === rule.tab;
    case 'preset_loaded':
      return (
        event.type === 'preset_loaded' &&
        (rule.presetId === undefined || event.presetId === rule.presetId)
      );
    case 'tool_selected':
      return event.type === 'tool_selected' && event.tool === rule.tool;
    case 'brush_applied':
      if (event.type !== 'brush_applied' || event.tool !== 'paint_landuse') return false;
      return rule.kind === 'urban' ? event.vegType === VEG_TYPES.URBAN : true;
    case 'defence_added':
      return event.type === 'defence_added';
    case 'defence_retracted':
      return event.type === 'defence_retracted';
    case 'defence_deployed':
      return event.type === 'defence_deployed';
    case 'baseline_saved':
      return event.type === 'baseline_saved';
    case 'roi_ready':
      return event.type === 'roi_ready';
    case 'snow_cleared':
      return event.type === 'snow_cleared';
    case 'opendata':
      return event.type === 'opendata' && event.stage === rule.stage;
  }
}

export function applyTutorialEvent(
  state: TutorialPersistedState,
  event: TutorialEvent,
  ctx?: TutorialEvalContext,
): TutorialPersistedState {
  const step = getActiveTutorialStep(state);
  if (!step) return state;
  if (!matchesAdvanceRule(step.advanceOn, event)) return state;
  return advanceTutorialStep(state, ctx);
}
