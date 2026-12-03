import { useEffect } from 'react';
import { type Translator } from '../../i18n/i18n';
import { ResetIcon } from '../icons';
import { TUTORIAL_MODULES } from './tutorialSteps';
import { type TutorialModuleId, type TutorialPersistedState } from './tutorialTypes';

export interface TutorialMenuProps {
  readonly open: boolean;
  readonly t: Translator;
  readonly state: TutorialPersistedState;
  readonly onStartModule: (moduleId: TutorialModuleId) => void;
  readonly onRestartAll: () => void;
  readonly onClose: () => void;
}

/** Calm warm-paper module selector & restart menu opened from the TopBar Tutorial button. */
export function TutorialMenu(props: TutorialMenuProps) {
  const { open, t, state, onStartModule, onRestartAll, onClose } = props;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const doneCount = state.completedModules.length;
  const totalCount = TUTORIAL_MODULES.length;

  return (
    <div className="hs-tutorial-menu-backdrop" onClick={onClose}>
      <section
        className="hs-float-card hs-tutorial-menu"
        role="dialog"
        aria-label={t('tutorial.menu.title')}
        onClick={(ev) => ev.stopPropagation()}
      >
        <div className="hs-panel-head">
          <div>
            <h2 className="hs-tutorial-menu-title">{t('tutorial.menu.title')}</h2>
            <p className="hs-helper-text">{t('tutorial.menu.subtitle')}</p>
          </div>
          <button
            type="button"
            className="hs-btn hs-btn-icon hs-btn-ghost"
            aria-label={t('tutorial.menu.close')}
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <div className="hs-tutorial-menu-progress">
          <span>{t('tutorial.menu.progress', { done: doneCount, total: totalCount })}</span>
        </div>

        <div className="hs-tutorial-module-list">
          {TUTORIAL_MODULES.map((mod) => {
            const isCompleted = state.completedModules.includes(mod.id);
            const isActive = state.activeModule === mod.id;
            const actionLabel = isActive
              ? t('tutorial.menu.resume')
              : isCompleted
                ? t('tutorial.menu.replay')
                : t('tutorial.menu.start');

            return (
              <div
                key={mod.id}
                className={`hs-tutorial-module-card ${isActive ? 'is-active' : ''}`}
              >
                <div className="hs-tutorial-module-head">
                  <strong>{t(mod.titleKey)}</strong>
                  <div className="hs-tutorial-module-tags">
                    <span className="hs-preset-meta">{t(mod.durationKey)}</span>
                    {isActive ? (
                      <span className="hs-tag hs-tag-warn">{t('tutorial.menu.inProgress')}</span>
                    ) : isCompleted ? (
                      <span className="hs-tag hs-tag-ok">{t('tutorial.menu.completed')}</span>
                    ) : null}
                  </div>
                </div>
                <p className="hs-preset-desc">{t(mod.subtitleKey)}</p>
                <div className="hs-tutorial-module-actions">
                  <button
                    type="button"
                    className={`hs-btn hs-btn-compact ${isActive || !isCompleted ? 'hs-btn-primary' : ''}`}
                    onClick={() => onStartModule(mod.id)}
                  >
                    {actionLabel}
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        <div className="hs-tutorial-menu-footer">
          <button
            type="button"
            className="hs-btn hs-btn-compact hs-btn-ghost"
            onClick={onRestartAll}
          >
            <ResetIcon size={13} />
            <span>{t('tutorial.menu.restartAll')}</span>
          </button>
          <button type="button" className="hs-btn hs-btn-compact" onClick={onClose}>
            {t('tutorial.menu.close')}
          </button>
        </div>
      </section>
    </div>
  );
}
