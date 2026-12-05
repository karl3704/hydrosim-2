import { type OpenDataTutorialStage } from './tutorialTypes';

/**
 * Tiny window-level bus for tutorial progress that happens inside UI dialogs rather than in the
 * SimController (Session 26, module 6 "Catchment & river inflow"). The online-map dialog reports
 * its stages; `useTutorialController` listens. No-op outside the browser.
 */
const EVENT_NAME = 'hs-tutorial-opendata';

export function emitOpenDataTutorialStage(stage: OpenDataTutorialStage): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<OpenDataTutorialStage>(EVENT_NAME, { detail: stage }));
}

export function subscribeOpenDataTutorialStage(listener: (stage: OpenDataTutorialStage) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (ev: Event): void => listener((ev as CustomEvent<OpenDataTutorialStage>).detail);
  window.addEventListener(EVENT_NAME, handler);
  return () => window.removeEventListener(EVENT_NAME, handler);
}
