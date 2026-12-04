import { type Locale, type Translator } from '../../i18n/i18n';
import { type OpenDataCatchmentState } from './useOpenDataCatchment';

export interface CatchmentOptionsProps {
  readonly t: Translator;
  readonly locale: Locale;
  readonly state: OpenDataCatchmentState;
}

const STEPS = 100;

export function fmtKm2(km2: number, locale: Locale): string {
  const digits = km2 >= 10 ? 0 : km2 >= 1 ? 1 : 2;
  const s = km2.toFixed(digits);
  return locale === 'de' ? s.replace('.', ',') : s;
}

/** Log-scale slider bounds: a few dozen cells up to a third of the map. */
function sliderRange(state: OpenDataCatchmentState): readonly [number, number] {
  const cells = state.flow ? state.flow.nx * state.flow.ny : 0;
  const lo = Math.max(state.cellAreaKm2 * 12, 1e-4);
  const hi = Math.max(lo * 2, (cells * state.cellAreaKm2) / 3);
  return [lo, hi];
}

/** Sub-catchment switch + size slider, the (honestly greyed) official boundaries switch, and the uncertainty note. */
export function CatchmentOptions(props: CatchmentOptionsProps) {
  const { t, locale, state } = props;
  const [lo, hi] = sliderRange(state);
  const toIndex = (km2: number): number => Math.round((STEPS * Math.log(Math.min(hi, Math.max(lo, km2)) / lo)) / Math.log(hi / lo));
  const fromIndex = (i: number): number => lo * (hi / lo) ** (i / STEPS);
  const pieces = state.partition?.count ?? 0;

  return (
    <div className="hs-catchment-options">
      <label className="hs-check-row">
        <input type="checkbox" checked={state.subOn} disabled={!state.flow} onChange={(e) => state.setSubOn(e.target.checked)} />
        <span><strong>{t('panel.catchment.sub.label')}</strong> — {t('panel.catchment.sub.hint')}</span>
      </label>
      {state.subOn ? (
        <label className="hs-catchment-slider">
          <span>{t('panel.catchment.sub.size', { km2: fmtKm2(state.thresholdKm2, locale), n: pieces })}</span>
          <input type="range" min={0} max={STEPS} step={1} value={toIndex(state.thresholdKm2)}
            aria-label={t('panel.catchment.sub.sizeAria')}
            onChange={(e) => state.setThresholdKm2(fromIndex(Number(e.target.value)))} />
        </label>
      ) : null}
      <label className="hs-check-row is-disabled" title={t('panel.catchment.official.hint')}>
        <input type="checkbox" checked={false} disabled aria-describedby="hs-catchment-official-hint" />
        <span>
          <strong>{t('panel.catchment.official.label')}</strong>
          <span id="hs-catchment-official-hint" className="hs-catchment-official-hint"> — {t('panel.catchment.official.hint')}</span>
        </span>
      </label>
      <p className="hs-v2-note">{t('panel.catchment.uncertain')}</p>
    </div>
  );
}
