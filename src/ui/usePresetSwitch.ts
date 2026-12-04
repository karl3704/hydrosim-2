import { useCallback, useState, type RefObject } from 'react';
import { type PresetId } from '../presets/presetRegistry';
import { type SimController } from './simController';

export interface PresetSwitch {
  readonly pendingPresetId: PresetId | null;
  readonly select: (id: PresetId) => void;
  readonly discardAndSwitch: () => void;
  readonly saveAndSwitch: () => void;
  readonly cancel: () => void;
  /** Loads without the unsaved-edits check (tutorial scripts). */
  readonly loadDirect: (id: PresetId) => void;
}

/** Loads an example landscape, asking first when the current map has unsaved manual edits. */
export function usePresetSwitch(
  controllerRef: RefObject<SimController | null>,
  saveCurrent: () => void,
): PresetSwitch {
  const [pendingPresetId, setPendingPresetId] = useState<PresetId | null>(null);

  const select = useCallback((id: PresetId) => {
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    const st = ctrl.getState();
    if (st.hasManualEdits && id !== st.activePresetId) {
      setPendingPresetId(id);
      return;
    }
    setPendingPresetId(null);
    ctrl.loadPreset(id);
  }, [controllerRef]);

  const loadPending = useCallback((save: boolean) => {
    if (!pendingPresetId) return;
    if (save) saveCurrent();
    const target = pendingPresetId;
    setPendingPresetId(null);
    controllerRef.current?.loadPreset(target);
  }, [pendingPresetId, saveCurrent, controllerRef]);

  const discardAndSwitch = useCallback(() => loadPending(false), [loadPending]);
  const saveAndSwitch = useCallback(() => loadPending(true), [loadPending]);
  const cancel = useCallback(() => setPendingPresetId(null), []);
  const loadDirect = useCallback((id: PresetId) => {
    setPendingPresetId(null);
    controllerRef.current?.loadPreset(id);
  }, [controllerRef]);

  return { pendingPresetId, select, discardAndSwitch, saveAndSwitch, cancel, loadDirect };
}
