/**
 * Visible "why can't I press this?" line for a disabled button (Session 26, user rule): says what is
 * missing and what to do. Rendered right next to the button and linked via `aria-describedby`;
 * the same text goes into the button's `title` so a hover also explains it.
 */
export interface DisabledReasonProps {
  readonly id: string;
  readonly reason: string | null;
  readonly align?: 'start' | 'end';
}

export function DisabledReason(props: DisabledReasonProps) {
  const { id, reason, align = 'start' } = props;
  if (!reason) return null;
  return (
    <p id={id} className={`hs-why-disabled ${align === 'end' ? 'is-end' : ''}`}>
      <span className="hs-why-icon" aria-hidden="true">i</span>
      <span>{reason}</span>
    </p>
  );
}

/** Props to spread onto the gated button: native `disabled`, hover `title`, and the screen-reader link. */
export function gatedButtonProps(id: string, reason: string | null, busy = false) {
  return {
    disabled: reason !== null || busy,
    title: reason ?? undefined,
    'aria-describedby': reason ? id : undefined,
  } as const;
}
