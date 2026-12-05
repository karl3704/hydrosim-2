import { type TutorialModuleSpec, type TutorialStep } from './tutorialTypes';

/**
 * Module 6 — "Catchment & river inflow" (Session 26): hands-on inside the online-map dialog. The
 * tutorial card moves into the open dialog (top layer); the dialog reports its stages through
 * `tutorialUiEvents`. Needs internet for the elevation download — every waiting step has "Skip",
 * so the module can also be read through offline.
 */
export const CATCHMENT_MODULE: TutorialModuleSpec = {
  id: 'catchment',
  order: 6,
  titleKey: 'tutorial.module.catchment.title',
  subtitleKey: 'tutorial.module.catchment.subtitle',
  durationKey: 'tutorial.module.catchment.duration',
  presetId: 'pi5-valley-256',
  defaultSpeed: 60,
  startPaused: true,
};

export const CATCHMENT_STEPS: readonly TutorialStep[] = [
  {
    id: 'catchment.1',
    module: 'catchment',
    anchor: 'map-catchment',
    textKey: 'tutorial.step.catchment.1',
    advanceOn: { type: 'opendata', stage: 'dialog_open' },
    prerequisite: { preset: 'pi5-valley-256', paused: true, openSidebar: true, tab: 'scenarios' },
  },
  {
    id: 'catchment.2',
    module: 'catchment',
    anchor: 'opendata-fetch',
    textKey: 'tutorial.step.catchment.2',
    advanceOn: { type: 'opendata', stage: 'terrain_ready' },
  },
  {
    id: 'catchment.3',
    module: 'catchment',
    anchor: 'catchment-pad',
    textKey: 'tutorial.step.catchment.3',
    advanceOn: { type: 'opendata', stage: 'outlet_picked' },
  },
  {
    id: 'catchment.4',
    module: 'catchment',
    anchor: 'catchment-options',
    textKey: 'tutorial.step.catchment.4',
    advanceOn: 'next',
  },
  {
    id: 'catchment.5',
    module: 'catchment',
    anchor: 'river-inflow',
    textKey: 'tutorial.step.catchment.5',
    advanceOn: 'next',
  },
  {
    id: 'catchment.6',
    module: 'catchment',
    anchor: 'opendata-load',
    textKey: 'tutorial.step.catchment.6',
    advanceOn: { type: 'opendata', stage: 'imported' },
  },
  {
    id: 'catchment.7',
    module: 'catchment',
    anchor: 'play',
    textKey: 'tutorial.step.catchment.7',
    advanceOn: { type: 'run_state', running: true },
  },
  {
    id: 'catchment.8',
    module: 'catchment',
    anchor: 'hydrograph',
    textKey: 'tutorial.step.catchment.8',
    advanceOn: 'next',
    prerequisite: { expandHydrograph: true },
  },
];
