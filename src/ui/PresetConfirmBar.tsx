import { type Translator } from '../i18n/i18n';

export interface PresetConfirmBarProps {
  readonly t: Translator;
  readonly presetName: string;
  readonly onSaveAndSwitch: () => void;
  readonly onDiscard: () => void;
  readonly onCancel: () => void;
}

/** Warns before an example landscape replaces a map that has unsaved edits. */
export function PresetConfirmBar(props: PresetConfirmBarProps) {
  const { t, presetName, onSaveAndSwitch, onDiscard, onCancel } = props;
  const title = t('panel.confirmSwitch.title', { name: presetName });
  return (
    <div className="hs-confirm-bar" role="alertdialog" aria-label={title}>
      <span>{title}</span>
      <div className="hs-confirm-actions">
        <button type="button" className="hs-btn hs-btn-compact hs-btn-primary" onClick={onSaveAndSwitch}>
          {t('panel.confirmSwitch.save')}
        </button>
        <button type="button" className="hs-btn hs-btn-compact" onClick={onDiscard}>
          {t('panel.confirmSwitch.discard')}
        </button>
        <button type="button" className="hs-btn hs-btn-compact hs-btn-ghost" onClick={onCancel}>
          {t('action.cancel')}
        </button>
      </div>
    </div>
  );
}
