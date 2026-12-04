import { useCallback, useEffect, useState } from 'react';
import { isEditableTarget } from '../domHelpers';
import { pulseElement, type HelpEntry } from './helpEntries';
import { type SidebarTabId } from '../panels/ControlSidebar';

export interface HelpNavigationDeps {
  readonly setSidebarOpen: (open: boolean) => void;
  readonly changeTab: (tab: SidebarTabId) => void;
}

export interface HelpNavigation {
  readonly helpOpen: boolean;
  readonly openHelp: () => void;
  readonly closeHelp: () => void;
  readonly locate: (entry: HelpEntry) => void;
  /** Opens the Map tab (used by the top-bar map name). */
  readonly openMapTab: () => void;
}

/** Help sheet state, the "?" shortcut and "Show me" (open the right tab, then flash the control). */
export function useHelpNavigation(deps: HelpNavigationDeps): HelpNavigation {
  const { setSidebarOpen, changeTab } = deps;
  const [helpOpen, setHelpOpen] = useState(false);

  const openHelp = useCallback(() => setHelpOpen(true), []);
  const closeHelp = useCallback(() => setHelpOpen(false), []);

  const locate = useCallback((entry: HelpEntry) => {
    setHelpOpen(false);
    if (entry.tab) {
      setSidebarOpen(true);
      changeTab(entry.tab);
    }
    window.setTimeout(() => pulseElement(entry.selector), 80);
  }, [setSidebarOpen, changeTab]);

  const openMapTab = useCallback(() => {
    setSidebarOpen(true);
    changeTab('scenarios');
  }, [setSidebarOpen, changeTab]);

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (ev.key !== '?' || ev.ctrlKey || ev.metaKey || ev.altKey || isEditableTarget(ev.target)) return;
      ev.preventDefault();
      setHelpOpen((open) => !open);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return { helpOpen, openHelp, closeHelp, locate, openMapTab };
}
