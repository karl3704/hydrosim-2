import { type Locale, type Translator } from '../../i18n/i18n';
import { type BudgetEstimate, type DeviceProfile } from '../../presets/deviceBudget';

export interface BudgetHintsProps {
  readonly t: Translator;
  readonly locale: Locale;
  readonly estimate: BudgetEstimate;
  readonly device: DeviceProfile;
  /** Optional "use the suggestion" action (shown only when the suggestion differs from the current choice). */
  readonly suggestion?: { readonly label: string; readonly onApply: () => void } | null;
}

function fmt(n: number, locale: Locale, digits = 0): string {
  return n.toLocaleString(locale === 'de' ? 'de-DE' : 'en-US', { maximumFractionDigits: digits });
}

/** Approximate speed as a calm, rounded number (no false precision). */
function roundSpeed(x: number): number {
  if (x >= 100) return Math.round(x / 50) * 50;
  if (x >= 20) return Math.round(x / 10) * 10;
  if (x >= 3) return Math.round(x);
  return Math.max(0.5, Math.round(x * 2) / 2);
}

/** Honest device budget: memory vs. this device, rough speed, and plain-language warnings (all overridable). */
export function BudgetHints(props: BudgetHintsProps) {
  const { t, locale, estimate, device, suggestion } = props;
  const severe = estimate.warnings.includes('memory_over') || estimate.warnings.includes('too_large');
  const tone = severe ? 'is-heavy' : estimate.speedTier === 'smooth' ? 'is-comfortable' : 'is-moderate';
  const stormMinutes = Math.max(1, Math.round(60 / Math.max(0.5, estimate.approxSpeed)));
  return (
    <div className={`hs-budget hs-newmap-tier ${tone}`} role="status" data-tutorial-id="device-budget">
      <p className="hs-budget-line">
        {t(`panel.budget.speed.${estimate.speedTier}`, { x: fmt(roundSpeed(estimate.approxSpeed), locale, 1), min: stormMinutes })}
      </p>
      <p className="hs-budget-line">
        {t(device.memoryKnown ? 'panel.budget.memory' : 'panel.budget.memoryUnknown', {
          mb: fmt(Math.round(estimate.memoryMb), locale), budget: fmt(Math.round(estimate.budgetMb), locale),
        })}
      </p>
      {estimate.warnings.map((w) => (w === 'slow' ? null : (
        <p key={w} className={`hs-budget-warn ${w === 'memory_over' || w === 'too_large' ? 'is-severe' : ''}`}>
          {t(`panel.budget.warn.${w}`, { m: fmt(estimate.smallestStreamM, locale) })}
        </p>
      )))}
      {suggestion ? (
        <button type="button" className="hs-btn hs-btn-compact hs-budget-apply" onClick={suggestion.onApply}>{suggestion.label}</button>
      ) : null}
    </div>
  );
}
