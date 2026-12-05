import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useModalDialogHost } from './useModalDialogHost';
import { type Translator } from '../../i18n/i18n';
import { getActiveTutorialStep } from './tutorialState';
import { getNextOpenTutorialModule, getStepsForModule, getTutorialModuleSpec } from './tutorialSteps';
import {
  TUTORIAL_ANCHOR_LOCATIONS,
  type TutorialModuleId,
  type TutorialPersistedState,
} from './tutorialTypes';
import {
  computeTutorialCardPosition,
  readTutorialAnchorRect,
  type TutorialRectBox,
} from './tutorialLayout';

export interface TutorialOverlayProps {
  readonly t: Translator;
  readonly state: TutorialPersistedState;
  readonly onNext: () => void;
  readonly onSkip: () => void;
  readonly onEndModule: () => void;
  readonly onStartModule: (moduleId: TutorialModuleId) => void;
  readonly onOpenMenu: () => void;
  readonly onDismissComplete: () => void;
}

export function TutorialOverlay(props: TutorialOverlayProps) {
  const { t, state, onNext, onSkip, onEndModule, onStartModule, onOpenMenu, onDismissComplete } = props;
  const step = getActiveTutorialStep(state);
  const dialogHost = useModalDialogHost();
  // Inside an open modal dialog the card must live in that dialog (top layer), or it is hidden and inert.
  const mount = (node: ReactNode): ReactNode => (dialogHost ? createPortal(node, dialogHost) : node);
  const [anchorRect, setAnchorRect] = useState<TutorialRectBox | null>(null);
  const [viewport, setViewport] = useState<{ readonly w: number; readonly h: number }>(() =>
    typeof window !== 'undefined' ? { w: window.innerWidth, h: window.innerHeight } : { w: 1280, h: 800 },
  );

  useEffect(() => {
    if (!step || typeof window === 'undefined') {
      setAnchorRect(null);
      return;
    }

    let rafId: number | null = null;
    let scrolledAnchor = false;
    const syncRect = (): void => {
      const { rect, el } = readTutorialAnchorRect(step.anchor);
      if (el && !scrolledAnchor && TUTORIAL_ANCHOR_LOCATIONS[step.anchor].region === 'sidebar') {
        scrolledAnchor = true;
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        const afterScroll = readTutorialAnchorRect(step.anchor);
        setAnchorRect(afterScroll.rect);
      } else {
        setAnchorRect(rect);
      }
      setViewport({ w: window.innerWidth, h: window.innerHeight });
    };

    const scheduleSync = (): void => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(syncRect);
    };

    syncRect();
    const timerA = window.setTimeout(syncRect, 100);
    const timerB = window.setTimeout(syncRect, 350);

    window.addEventListener('resize', scheduleSync);
    window.addEventListener('scroll', scheduleSync, true);
    let mo: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined' && document.body) {
      mo = new MutationObserver(scheduleSync);
      mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-tutorial-id', 'open', 'class'] });
    }

    return () => {
      window.clearTimeout(timerA);
      window.clearTimeout(timerB);
      if (rafId !== null) cancelAnimationFrame(rafId);
      window.removeEventListener('resize', scheduleSync);
      window.removeEventListener('scroll', scheduleSync, true);
      mo?.disconnect();
    };
  }, [step]);

  if (!step && state.lastCompletedModule) {
    const finished = getTutorialModuleSpec(state.lastCompletedModule);
    const nextMod = getNextOpenTutorialModule(state.lastCompletedModule, state.completedModules);
    return mount(
      <div className="hs-tutorial-layer" aria-live="polite">
        <section
          className="hs-float-card hs-tutorial-card hs-tutorial-complete-card"
          role="region"
          aria-label={t('tutorial.complete.title')}
        >
          <div className="hs-tutorial-card-head">
            <span className="hs-tag hs-tag-ok">{t('tutorial.complete.title')}</span>
            <button
              type="button"
              className="hs-btn hs-btn-icon hs-btn-ghost"
              aria-label={t('tutorial.menu.close')}
              onClick={onDismissComplete}
            >
              ×
            </button>
          </div>
          <p className="hs-tutorial-card-text">
            {nextMod
              ? t('tutorial.complete.body', { module: t(finished.titleKey) })
              : t('tutorial.complete.allDone')}
          </p>
          <div className="hs-tutorial-card-actions">
            {nextMod ? (
              <button
                type="button"
                className="hs-btn hs-btn-compact hs-btn-primary"
                onClick={() => onStartModule(nextMod.id)}
              >
                {t('tutorial.complete.nextModule', { module: t(nextMod.titleKey) })}
              </button>
            ) : null}
            <button type="button" className="hs-btn hs-btn-compact" onClick={onOpenMenu}>
              {t('tutorial.complete.overview')}
            </button>
            <button type="button" className="hs-btn hs-btn-compact hs-btn-ghost" onClick={onDismissComplete}>
              {t('tutorial.complete.close')}
            </button>
          </div>
        </section>
      </div>,
    );
  }

  if (!step) return null;

  const moduleSpec = getTutorialModuleSpec(step.module);
  const moduleSteps = getStepsForModule(step.module);
  const stepNum = state.stepIndex + 1;
  const totalSteps = moduleSteps.length;
  const isManualAdvance = step.advanceOn === 'next';
  const isLastStep = stepNum === totalSteps;
  const loc = TUTORIAL_ANCHOR_LOCATIONS[step.anchor];
  const isSceneLike = step.anchor === 'scene' || step.anchor === 'camera';
  const dimOutside = !loc.noBackdropDim && !isSceneLike;
  const cardPos = computeTutorialCardPosition(step.anchor, anchorRect, viewport.w, viewport.h,
    dialogHost ? dialogHost.getBoundingClientRect() : null);
  const pad = isSceneLike ? 0 : 6;

  return mount(
    <div className="hs-tutorial-layer" aria-live="polite">
      {anchorRect ? (
        <div
          className={`hs-tutorial-spotlight ${dimOutside ? 'is-dimmed' : 'is-outline-only'}`}
          aria-hidden="true"
          style={{
            left: Math.max(0, anchorRect.left - pad),
            top: Math.max(0, anchorRect.top - pad),
            width: Math.min(viewport.w, anchorRect.width + pad * 2),
            height: Math.min(viewport.h, anchorRect.height + pad * 2),
          }}
        />
      ) : null}

      <section
        className="hs-float-card hs-tutorial-card"
        role="region"
        aria-label={t(moduleSpec.titleKey)}
        style={{ left: cardPos.left, top: cardPos.top }}
      >
        <div className="hs-tutorial-card-head">
          <strong className="hs-tutorial-card-title">{t(moduleSpec.titleKey)}</strong>
          <span className="hs-preset-meta">
            {t('tutorial.card.stepCounter', { current: stepNum, total: totalSteps })}
          </span>
        </div>

        <div className="hs-tutorial-progress-track" aria-hidden="true">
          <div
            className="hs-tutorial-progress-fill"
            style={{ width: `${(stepNum / Math.max(1, totalSteps)) * 100}%` }}
          />
        </div>

        <p className="hs-tutorial-card-text">{t(step.textKey)}</p>

        {!anchorRect ? (
          <p className="hs-tutorial-card-cue">{t('tutorial.card.anchorMissing')}</p>
        ) : !isManualAdvance ? (
          <p className="hs-tutorial-card-cue">
            <span className="hs-tutorial-pulse-dot" aria-hidden="true" />
            <span>{t('tutorial.card.waiting')}</span>
          </p>
        ) : null}

        <div className="hs-tutorial-card-actions">
          {isManualAdvance ? (
            <button type="button" className="hs-btn hs-btn-compact hs-btn-primary" onClick={onNext}>
              {isLastStep ? t('tutorial.card.finish') : t('tutorial.card.next')}
            </button>
          ) : (
            <button type="button" className="hs-btn hs-btn-compact" onClick={onSkip}>
              {t('tutorial.card.skip')}
            </button>
          )}
          <button type="button" className="hs-btn hs-btn-compact hs-btn-ghost" onClick={onEndModule}>
            {t('tutorial.card.end')}
          </button>
        </div>
      </section>
    </div>,
  );
}
