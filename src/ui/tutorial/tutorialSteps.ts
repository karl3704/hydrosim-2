import {
  type TutorialModuleId,
  type TutorialModuleSpec,
  type TutorialStep,
} from './tutorialTypes';
import { OWN_MAP_MODULE, OWN_MAP_STEPS } from './tutorialStepsOwnMap';
import { CATCHMENT_MODULE, CATCHMENT_STEPS } from './tutorialStepsCatchment';

export const TUTORIAL_MODULES: readonly TutorialModuleSpec[] = [
  {
    id: 'basics',
    order: 1,
    titleKey: 'tutorial.module.basics.title',
    subtitleKey: 'tutorial.module.basics.subtitle',
    durationKey: 'tutorial.module.basics.duration',
    presetId: 'pi5-valley-256',
    defaultSpeed: 60,
    startPaused: true,
  },
  {
    id: 'landscape',
    order: 2,
    titleKey: 'tutorial.module.landscape.title',
    subtitleKey: 'tutorial.module.landscape.subtitle',
    durationKey: 'tutorial.module.landscape.duration',
    presetId: 'pi5-valley-256',
    defaultSpeed: 60,
    startPaused: true,
  },
  {
    id: 'defences',
    order: 3,
    titleKey: 'tutorial.module.defences.title',
    subtitleKey: 'tutorial.module.defences.subtitle',
    durationKey: 'tutorial.module.defences.duration',
    presetId: 'floodplain-town',
    defaultSpeed: 300,
    startPaused: true,
  },
  {
    id: 'snow',
    order: 4,
    titleKey: 'tutorial.module.snow.title',
    subtitleKey: 'tutorial.module.snow.subtitle',
    durationKey: 'tutorial.module.snow.duration',
    presetId: 'alpine-rain-on-snow',
    defaultSpeed: 300,
    startPaused: true,
  },
  OWN_MAP_MODULE,
  CATCHMENT_MODULE,
] as const;

export const TUTORIAL_STEPS: readonly TutorialStep[] = [
  // Module 1 — First Steps (~2 min, pi5-valley-256, 60×)
  {
    id: 'basics.1',
    module: 'basics',
    anchor: 'scene',
    textKey: 'tutorial.step.basics.1',
    advanceOn: 'next',
    prerequisite: { preset: 'pi5-valley-256', speed: 60, paused: true },
  },
  {
    id: 'basics.2',
    module: 'basics',
    anchor: 'camera',
    textKey: 'tutorial.step.basics.2',
    advanceOn: { type: 'camera_moved' },
  },
  {
    id: 'basics.3',
    module: 'basics',
    anchor: 'play',
    textKey: 'tutorial.step.basics.3',
    advanceOn: { type: 'run_state', running: true },
    skipIf: (ctx) => ctx.running,
  },
  {
    id: 'basics.4',
    module: 'basics',
    anchor: 'hud-rain',
    textKey: 'tutorial.step.basics.4',
    advanceOn: { type: 'sim_time_gte', sec: 120 },
  },
  {
    id: 'basics.5',
    module: 'basics',
    anchor: 'hydrograph',
    textKey: 'tutorial.step.basics.5',
    advanceOn: { type: 'phase', phase: 'rising' },
    prerequisite: { expandHydrograph: true },
  },
  {
    id: 'basics.6',
    module: 'basics',
    anchor: 'speed',
    textKey: 'tutorial.step.basics.6',
    advanceOn: 'next',
  },
  {
    id: 'basics.7',
    module: 'basics',
    anchor: 'reset',
    textKey: 'tutorial.step.basics.7',
    advanceOn: { type: 'reset' },
  },

  // Module 2 — Shape the Landscape (~3 min, pi5-valley-256, paused)
  {
    id: 'landscape.1',
    module: 'landscape',
    anchor: 'tab-editor',
    textKey: 'tutorial.step.landscape.1',
    advanceOn: { type: 'tab', tab: 'editor' },
    prerequisite: { preset: 'pi5-valley-256', paused: true, openSidebar: true },
    skipIf: (ctx) => ctx.activeTab === 'editor',
  },
  {
    id: 'landscape.2',
    module: 'landscape',
    anchor: 'tool-landuse',
    textKey: 'tutorial.step.landscape.2',
    advanceOn: { type: 'brush_applied', kind: 'landuse' },
    prerequisite: { openSidebar: true, tab: 'editor' },
  },
  {
    id: 'landscape.3',
    module: 'landscape',
    anchor: 'tool-landuse-type',
    textKey: 'tutorial.step.landscape.3',
    advanceOn: { type: 'brush_applied', kind: 'urban' },
    prerequisite: { openSidebar: true, tab: 'editor', editorTool: 'paint_landuse' },
  },
  {
    id: 'landscape.4',
    module: 'landscape',
    anchor: 'play',
    textKey: 'tutorial.step.landscape.4',
    advanceOn: { type: 'sim_time_gte', sec: 900 },
    prerequisite: { speed: 300, editorTool: 'navigate' },
  },
  {
    id: 'landscape.5',
    module: 'landscape',
    anchor: 'hydrograph',
    textKey: 'tutorial.step.landscape.5',
    advanceOn: 'next',
    prerequisite: { expandHydrograph: true },
  },

  // Module 3 — Defences & Costs (~5 min, floodplain-town)
  {
    id: 'defences.1',
    module: 'defences',
    anchor: 'preset-floodplain-town',
    textKey: 'tutorial.step.defences.1',
    advanceOn: { type: 'preset_loaded', presetId: 'floodplain-town' },
    prerequisite: { openSidebar: true, tab: 'scenarios' },
    skipIf: (ctx) => ctx.activePresetId === 'floodplain-town',
  },
  {
    id: 'defences.2',
    module: 'defences',
    anchor: 'budget-mobile-retract',
    textKey: 'tutorial.step.defences.2',
    advanceOn: { type: 'defence_retracted' },
    prerequisite: { preset: 'floodplain-town', openSidebar: true, tab: 'impact' },
    skipIf: (ctx) => !ctx.mobileBarrierDeployed,
  },
  {
    id: 'defences.3',
    module: 'defences',
    anchor: 'play',
    textKey: 'tutorial.step.defences.3',
    advanceOn: { type: 'sim_time_gte', sec: 900 },
    prerequisite: { preset: 'floodplain-town', speed: 300 },
  },
  {
    id: 'defences.4',
    module: 'defences',
    anchor: 'damage-range',
    textKey: 'tutorial.step.defences.4',
    advanceOn: 'next',
    prerequisite: { openSidebar: true, tab: 'impact' },
  },
  {
    id: 'defences.5',
    module: 'defences',
    anchor: 'roi-save-baseline',
    textKey: 'tutorial.step.defences.5',
    advanceOn: { type: 'baseline_saved' },
    prerequisite: { openSidebar: true, tab: 'impact', openRoiDetails: true },
  },
  {
    id: 'defences.6',
    module: 'defences',
    anchor: 'budget-mobile-deploy',
    textKey: 'tutorial.step.defences.6',
    advanceOn: { type: 'defence_deployed' },
    prerequisite: { openSidebar: true, tab: 'impact' },
    skipIf: (ctx) => ctx.mobileBarrierDeployed,
  },
  {
    id: 'defences.7',
    module: 'defences',
    anchor: 'reset',
    textKey: 'tutorial.step.defences.7',
    advanceOn: { type: 'reset' },
  },
  {
    id: 'defences.8',
    module: 'defences',
    anchor: 'play',
    textKey: 'tutorial.step.defences.8',
    advanceOn: { type: 'roi_ready' },
  },
  {
    id: 'defences.9',
    module: 'defences',
    anchor: 'roi-bcr',
    textKey: 'tutorial.step.defences.9',
    advanceOn: 'next',
    prerequisite: { openSidebar: true, tab: 'impact', openRoiDetails: true },
  },
  {
    id: 'defences.10',
    module: 'defences',
    anchor: 'roi-period',
    textKey: 'tutorial.step.defences.10',
    advanceOn: 'next',
    prerequisite: { openSidebar: true, tab: 'impact', openRoiDetails: true },
  },

  // Module 4 — Snow & Thaw (~3 min, alpine-rain-on-snow)
  {
    id: 'snow.1',
    module: 'snow',
    anchor: 'preset-alpine',
    textKey: 'tutorial.step.snow.1',
    advanceOn: { type: 'preset_loaded', presetId: 'alpine-rain-on-snow' },
    prerequisite: { openSidebar: true, tab: 'scenarios' },
    skipIf: (ctx) => ctx.activePresetId === 'alpine-rain-on-snow',
  },
  {
    id: 'snow.2',
    module: 'snow',
    anchor: 'scene',
    textKey: 'tutorial.step.snow.2',
    advanceOn: 'next',
    prerequisite: { preset: 'alpine-rain-on-snow', paused: true },
  },
  {
    id: 'snow.3',
    module: 'snow',
    anchor: 'play',
    textKey: 'tutorial.step.snow.3',
    advanceOn: { type: 'sim_time_gte', sec: 1800 },
    prerequisite: { preset: 'alpine-rain-on-snow', speed: 300 },
  },
  {
    id: 'snow.4',
    module: 'snow',
    anchor: 'hydrograph',
    textKey: 'tutorial.step.snow.4',
    advanceOn: 'next',
    prerequisite: { expandHydrograph: true },
  },
  {
    id: 'snow.5',
    module: 'snow',
    anchor: 'snow-clear',
    textKey: 'tutorial.step.snow.5',
    advanceOn: { type: 'snow_cleared' },
    prerequisite: { openSidebar: true, tab: 'impact' },
  },

  // Module 5 — Your Own Map (~3 min, v3 tour: map shapes, real places, catchments, river inflow)
  ...OWN_MAP_STEPS,
  ...CATCHMENT_STEPS,
] as const;

export function getTutorialModuleSpec(moduleId: TutorialModuleId): TutorialModuleSpec {
  const found = TUTORIAL_MODULES.find((m) => m.id === moduleId);
  if (!found) throw new RangeError(`Unknown tutorial module: ${moduleId}`);
  return found;
}

export function getStepsForModule(moduleId: TutorialModuleId): readonly TutorialStep[] {
  return TUTORIAL_STEPS.filter((step) => step.module === moduleId);
}

export function getNextTutorialModule(moduleId: TutorialModuleId): TutorialModuleSpec | null {
  const idx = TUTORIAL_MODULES.findIndex((m) => m.id === moduleId);
  if (idx < 0 || idx + 1 >= TUTORIAL_MODULES.length) return null;
  return TUTORIAL_MODULES[idx + 1]!;
}

/**
 * The next module (in menu order, wrapping around) the user has not finished yet;
 * `null` only when every module is completed — so "all done" is never claimed early.
 */
export function getNextOpenTutorialModule(
  moduleId: TutorialModuleId,
  completed: readonly TutorialModuleId[],
): TutorialModuleSpec | null {
  const idx = TUTORIAL_MODULES.findIndex((m) => m.id === moduleId);
  for (let k = 1; k < TUTORIAL_MODULES.length; k++) {
    const candidate = TUTORIAL_MODULES[(idx + k) % TUTORIAL_MODULES.length]!;
    if (!completed.includes(candidate.id)) return candidate;
  }
  return null;
}
