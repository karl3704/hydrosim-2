import { type ReactNode } from 'react';
import { DisabledReason } from '../DisabledReason';

/**
 * Calm building blocks for the four sidebar tabs (Session 26.1 clarity pass, part 2): numbered section
 * titles so the order of work is obvious, and an action bar that stays at the bottom of the scrolling
 * sidebar with the "why is this greyed out?" line right above the main button — the same pattern as
 * the map dialogs. Sections keep their own markup (and `data-find` anchors); only the title changes.
 */
export function StepTitle(props: { readonly n: number; readonly title: string; readonly hint?: string }) {
  return (
    <>
      <h2 className="hs-section-title hs-step-title">
        <span className="hs-dlg-step-num" aria-hidden="true">{props.n}</span>
        <span>{props.title}</span>
      </h2>
      {props.hint ? <p className="hs-helper-text hs-step-hint">{props.hint}</p> : null}
    </>
  );
}

export function TabActionBar(props: { readonly reasonId: string; readonly reason: string | null; readonly children: ReactNode }) {
  return (
    <div className="hs-tab-actions">
      <DisabledReason id={props.reasonId} reason={props.reason} />
      {props.children}
    </div>
  );
}
