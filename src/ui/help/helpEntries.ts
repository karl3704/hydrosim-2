import { type TranslationKey } from '../../i18n/i18n';
import { type SidebarTabId } from '../panels/ControlSidebar';

export type HelpGroupId = 'map' | 'edit' | 'results' | 'view';

/** One findable function: where it lives (`tab` + CSS `selector`) and its plain-language label. */
export interface HelpEntry {
  readonly id: string;
  readonly group: HelpGroupId;
  /** Sidebar tab to open first; omitted for always-visible controls. */
  readonly tab?: SidebarTabId;
  readonly selector: string;
  readonly labelKey: TranslationKey;
}

export const HELP_GROUPS: readonly { readonly id: HelpGroupId; readonly titleKey: TranslationKey }[] = [
  { id: 'map', titleKey: 'help.group.map' },
  { id: 'edit', titleKey: 'help.group.edit' },
  { id: 'results', titleKey: 'help.group.results' },
  { id: 'view', titleKey: 'help.group.view' },
];

export const HELP_ENTRIES: readonly HelpEntry[] = [
  { id: 'examples', group: 'map', tab: 'scenarios', selector: '[data-find="examples"]', labelKey: 'help.item.examples' },
  { id: 'newMap', group: 'map', tab: 'scenarios', selector: '[data-find="newMap"]', labelKey: 'help.item.newMap' },
  { id: 'onlineMap', group: 'map', tab: 'scenarios', selector: '[data-find="onlineMap"]', labelKey: 'help.item.onlineMap' },
  { id: 'catchment', group: 'map', tab: 'scenarios', selector: '[data-find="catchment"]', labelKey: 'help.item.catchment' },
  // Session 25.3: the river panel lives in the real-place preview, so "Show me" points at the row that opens it.
  { id: 'riverInflow', group: 'map', tab: 'scenarios', selector: '[data-find="onlineMap"]', labelKey: 'help.item.riverInflow' },
  { id: 'openFile', group: 'map', tab: 'scenarios', selector: '[data-find="openFile"]', labelKey: 'help.item.openFile' },
  { id: 'saveFile', group: 'map', tab: 'scenarios', selector: '[data-find="saveFile"]', labelKey: 'help.item.saveFile' },
  { id: 'season', group: 'map', tab: 'scenarios', selector: '[data-find="season"]', labelKey: 'help.item.season' },
  { id: 'tools', group: 'edit', tab: 'editor', selector: '[data-find="tools"]', labelKey: 'help.item.tools' },
  { id: 'rain', group: 'edit', tab: 'storm', selector: '[data-find="rain"]', labelKey: 'help.item.rain' },
  { id: 'damage', group: 'results', tab: 'impact', selector: '[data-find="damage"]', labelKey: 'help.item.damage' },
  { id: 'budget', group: 'results', tab: 'impact', selector: '[data-find="budget"]', labelKey: 'help.item.budget' },
  { id: 'drainage', group: 'results', tab: 'impact', selector: '[data-find="drainage"]', labelKey: 'help.item.drainage' },
  { id: 'snow', group: 'results', tab: 'impact', selector: '[data-find="snow"]', labelKey: 'help.item.snow' },
  { id: 'layers', group: 'view', selector: '[data-tutorial-id="map-layer-switcher"]', labelKey: 'help.item.layers' },
  { id: 'underground', group: 'view', selector: '[data-find="underground"]', labelKey: 'help.item.underground' },
  { id: 'details', group: 'view', selector: '[data-find="details"]', labelKey: 'help.item.details' },
  { id: 'hydrograph', group: 'view', selector: '[data-tutorial-id="hydrograph"]', labelKey: 'help.item.hydrograph' },
  { id: 'speed', group: 'view', selector: '[data-tutorial-id="speed"]', labelKey: 'help.item.speed' },
  { id: 'camera', group: 'view', selector: '[data-find="camera"]', labelKey: 'help.item.camera' },
  { id: 'language', group: 'view', selector: '[data-find="language"]', labelKey: 'help.item.language' },
];

const PULSE_CLASS = 'hs-find-pulse';

/** Scrolls the entry's element into view and flashes it briefly; retries while panels mount. */
export function pulseElement(selector: string, attempts = 12): void {
  if (typeof document === 'undefined') return;
  const el = document.querySelector<HTMLElement>(selector);
  if (!el) {
    if (attempts > 0) window.setTimeout(() => pulseElement(selector, attempts - 1), 60);
    return;
  }
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el.classList.remove(PULSE_CLASS);
  void el.offsetWidth;
  el.classList.add(PULSE_CLASS);
  window.setTimeout(() => el.classList.remove(PULSE_CLASS), 2400);
}
