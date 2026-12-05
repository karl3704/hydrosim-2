import { type ReactNode } from 'react';
import { DisabledReason } from '../DisabledReason';

/**
 * Calm building blocks for the long map dialogs (Session 26 clarity pass): numbered sections so the
 * order of work is obvious, and an action bar that stays visible at the bottom of the scrolling sheet,
 * with the "why is this greyed out?" line right next to the main button.
 */
export function DialogSection(props: {
  /** A number, or a letter for steps inside a card that already sits in a numbered tab step. */
  readonly n: number | string;
  readonly title: string;
  readonly children: ReactNode;
  readonly hint?: string;
}) {
  return (
    <section className="hs-dlg-step">
      <h3 className="hs-dlg-step-title">
        <span className="hs-dlg-step-num" aria-hidden="true">{props.n}</span>
        <span>{props.title}</span>
      </h3>
      {props.hint ? <p className="hs-helper-text hs-dlg-step-hint">{props.hint}</p> : null}
      {props.children}
    </section>
  );
}

export function DialogActionBar(props: { readonly reasonId: string; readonly reason: string | null; readonly sidebar?: boolean; readonly children: ReactNode }) {
  return (
    <div className={`hs-dlg-actions ${props.sidebar ? 'is-sidebar' : ''}`}>
      <DisabledReason id={props.reasonId} reason={props.reason} />
      <div className="hs-opendata-btn-pair">{props.children}</div>
    </div>
  );
}
