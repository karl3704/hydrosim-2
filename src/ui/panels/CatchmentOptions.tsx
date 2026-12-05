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
    <div className="hs-catchment-options" data-tutorial-id="catchment-options">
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
      <OfficialBoundaryRow t={t} state={state} />
      {state.official.status !== 'ready' ? <p className="hs-v2-note">{t('panel.catchment.uncertain')}</p> : null}
    </div>
  );
}

/** Official boundaries: a real switch in the USA and Baden-Württemberg, an honest greyed hint elsewhere (Session 26). */
function OfficialBoundaryRow(props: { readonly t: Translator; readonly state: OpenDataCatchmentState }) {
  const { t, state } = props;
  const { region, on, status, failure, partCount, truncated } = state.official;
  if (!region) {
    return (
      <label className="hs-check-row is-disabled">
        <input type="checkbox" checked={false} disabled aria-describedby="hs-catchment-official-hint" />
        <span>
          <strong>{t('panel.catchment.official.label')}</strong>
          <span id="hs-catchment-official-hint" className="hs-catchment-official-hint"> — {t('panel.catchment.official.hint')}</span>
        </span>
      </label>
    );
  }
  const statusText = !on ? null
    : !state.mask ? t('panel.catchment.official.needOutlet')
      : status === 'loading' ? t(`panel.catchment.official.loading.${region}`)
        : status === 'ready' ? (region === 'usa' ? t('panel.catchment.official.ready.usa') : (partCount === 1 ? t('panel.catchment.official.ready.bwOne') : t('panel.catchment.official.ready.bw', { n: partCount })))
          : status === 'fallback' ? t(region === 'bw' ? 'panel.catchment.official.fallback.bw' : 'panel.catchment.official.fallback')
            : status === 'failed' ? t(failure === 'no_data' ? 'panel.catchment.official.noData' : 'panel.catchment.official.failed') : null;
  return (
    <div className="hs-catchment-official">
      <label className="hs-check-row">
        <input type="checkbox" checked={on} disabled={!state.flow} onChange={(e) => state.setOfficialOn(e.target.checked)} />
        <span><strong>{t(`panel.catchment.official.label.${region}`)}</strong> — {t(`panel.catchment.official.about.${region}`)}</span>
      </label>
      {statusText ? <p className={`hs-helper-text ${status === 'failed' ? 'is-warn' : ''}`} role="status">{statusText}</p> : null}
      {on && state.official.labels ? (
        <p className="hs-legend-line"><span className="hs-legend-swatch" aria-hidden="true" />{t('panel.catchment.official.lines')}</p>
      ) : null}
      {on && truncated ? <p className="hs-helper-text is-warn">{t('panel.catchment.official.truncated')}</p> : null}
    </div>
  );
}
