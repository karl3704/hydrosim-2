import { type TutorialModuleSpec, type TutorialStep } from './tutorialTypes';

/**
 * Module 5 — "Your own map": a calm guided tour of the v3 map features (own map
 * wizard + free shapes, real places from the online map, catchment of a stream,
 * river inflow estimates, files, weather, soil column, help). Every step advances
 * with "Next" (or a tab click) so the tour also works offline: the online dialogs
 * are only pointed at, never opened automatically.
 */
export const OWN_MAP_MODULE: TutorialModuleSpec = {
  id: 'ownmap',
  order: 5,
  titleKey: 'tutorial.module.ownmap.title',
  subtitleKey: 'tutorial.module.ownmap.subtitle',
  durationKey: 'tutorial.module.ownmap.duration',
  presetId: 'pi5-valley-256',
  defaultSpeed: 60,
  startPaused: true,
};

const MAP_TAB = { openSidebar: true, tab: 'scenarios' } as const;

export const OWN_MAP_STEPS: readonly TutorialStep[] = [
  {
    id: 'ownmap.1',
    module: 'ownmap',
    anchor: 'map-new',
    textKey: 'tutorial.step.ownmap.1',
    advanceOn: 'next',
    prerequisite: { preset: 'pi5-valley-256', paused: true, ...MAP_TAB },
  },
  {
    id: 'ownmap.2',
    module: 'ownmap',
    anchor: 'map-online',
    textKey: 'tutorial.step.ownmap.2',
    advanceOn: 'next',
    prerequisite: MAP_TAB,
  },
  {
    id: 'ownmap.3',
    module: 'ownmap',
    anchor: 'map-catchment',
    textKey: 'tutorial.step.ownmap.3',
    advanceOn: 'next',
    prerequisite: MAP_TAB,
  },
  {
    id: 'ownmap.4',
    module: 'ownmap',
    anchor: 'map-online',
    textKey: 'tutorial.step.ownmap.4',
    advanceOn: 'next',
    prerequisite: MAP_TAB,
  },
  {
    id: 'ownmap.5',
    module: 'ownmap',
    anchor: 'map-file',
    textKey: 'tutorial.step.ownmap.5',
    advanceOn: 'next',
    prerequisite: MAP_TAB,
  },
  {
    id: 'ownmap.6',
    module: 'ownmap',
    anchor: 'tab-storm',
    textKey: 'tutorial.step.ownmap.6',
    advanceOn: { type: 'tab', tab: 'storm' },
    prerequisite: { openSidebar: true },
    skipIf: (ctx) => ctx.activeTab === 'storm',
  },
  {
    id: 'ownmap.7',
    module: 'ownmap',
    anchor: 'underground',
    textKey: 'tutorial.step.ownmap.7',
    advanceOn: 'next',
  },
  {
    id: 'ownmap.8',
    module: 'ownmap',
    anchor: 'help',
    textKey: 'tutorial.step.ownmap.8',
    advanceOn: 'next',
  },
];
