import { useEffect } from 'react';
import { type TranslationKey, type Translator } from '../../i18n/i18n';
import { HELP_ENTRIES, HELP_GROUPS, type HelpEntry } from './helpEntries';

export interface HelpSheetProps {
  readonly open: boolean;
  readonly t: Translator;
  readonly onClose: () => void;
  readonly onLocate: (entry: HelpEntry) => void;
  readonly onStartTour: () => void;
}

const SHORTCUTS = [
  { keys: '1 – 4', textKey: 'help.key.layers' },
  { keys: 'Esc', textKey: 'help.key.escape' },
  { keys: '?', textKey: 'help.key.help' },
  { keys: 'help.cap.shift', textKey: 'help.key.shift' },
  { keys: 'help.cap.alt', textKey: 'help.key.alt' },
] as const;

/** The one place that answers "where is …?" and lists every keyboard/mouse shortcut. */
export function HelpSheet(props: HelpSheetProps) {
  const { open, t, onClose, onLocate, onStartTour } = props;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="hs-tutorial-menu-backdrop hs-help-backdrop" onClick={onClose}>
      <section
        className="hs-float-card hs-help-sheet"
        role="dialog"
        aria-label={t('help.title')}
        onClick={(ev) => ev.stopPropagation()}
      >
        <div className="hs-panel-head">
          <div>
            <h2 className="hs-tutorial-menu-title">{t('help.title')}</h2>
            <p className="hs-helper-text">{t('help.subtitle')}</p>
          </div>
          <button type="button" className="hs-btn hs-btn-icon hs-btn-ghost" aria-label={t('help.close')} onClick={onClose}>
            ×
          </button>
        </div>

        <button type="button" className="hs-btn hs-btn-compact hs-btn-primary hs-help-tour" onClick={onStartTour}>
          {t('help.tour')}
        </button>

        <div className="hs-help-columns">
          {HELP_GROUPS.map((group) => (
            <div key={group.id} className="hs-help-group">
              <h3 className="hs-help-group-title">{t(group.titleKey)}</h3>
              <ul className="hs-help-list">
                {HELP_ENTRIES.filter((entry) => entry.group === group.id).map((entry) => (
                  <li key={entry.id}>
                    <button type="button" className="hs-help-row" onClick={() => onLocate(entry)}>
                      <span>{t(entry.labelKey)}</span>
                      <span className="hs-help-go">{t('help.showMe')} →</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ))}
          <div className="hs-help-group">
            <h3 className="hs-help-group-title">{t('help.keys.title')}</h3>
            <ul className="hs-help-list hs-help-keys">
              {SHORTCUTS.map((row) => (
                <li key={row.keys}>
                  <kbd className="hs-kbd">{row.keys.startsWith('help.') ? t(row.keys as TranslationKey) : row.keys}</kbd>
                  <span>{t(row.textKey)}</span>
                </li>
              ))}
              <li><span className="hs-help-mouse">{t('help.mouse.rotate')}</span></li>
            </ul>
          </div>
        </div>
      </section>
    </div>
  );
}
