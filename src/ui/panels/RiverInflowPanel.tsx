import { type TranslationKey } from '../../i18n/en';
import { type Locale, type Translator } from '../../i18n/i18n';
import { type DownstreamMode } from '../../io/openData/riverBoundaries';
import { ESTIMATE_RANGE, type AntecedentMoisture, type HydrologicSoilGroup, type UpstreamCover } from '../../io/openData/scsRunoff';
import { type RiverInflowState, type RiverRow } from './useRiverInflow';

export interface RiverInflowPanelProps {
  readonly t: Translator;
  readonly locale: Locale;
  readonly state: RiverInflowState;
}

const SOILS: readonly HydrologicSoilGroup[] = ['A', 'B', 'C', 'D'];
const COVERS: readonly UpstreamCover[] = ['forest', 'meadow', 'mixed', 'farmland', 'town'];
const MOISTURES: readonly AntecedentMoisture[] = ['dry', 'normal', 'wet'];
const OUT_MODES: readonly DownstreamMode[] = ['free', 'open', 'stage', 'rating'];

/** Discharge with 2 significant digits (≥ 10 → whole numbers), localised decimal mark. */
export function fmtQ(q: number, locale: Locale): string {
  const s = q >= 10 ? Math.round(q).toString() : q >= 1 ? q.toFixed(1) : q.toFixed(2);
  return locale === 'de' ? s.replace('.', ',') : s;
}

function RiverRowView({ t, locale, row, state }: { t: Translator; locale: Locale; row: RiverRow; state: RiverInflowState }) {
  const { plan, estimate, large } = row;
  const side = t(`panel.river.side.${plan.target.kind === 'edge' ? plan.target.segment.side : plan.target.side}` as TranslationKey);
  const km2 = fmtQ(plan.areaKm2, locale);
  const direct = estimate ? estimate.peakM3s - estimate.baseflowM3s : 0;
  return (
    <li className="hs-river-row">
      <label className="hs-check-row">
        <input type="checkbox" checked={row.included} onChange={(e) => state.setIncluded(plan.id, e.target.checked)}
          aria-label={t('panel.river.include')} />
        <span>
          <strong>{t(plan.target.kind === 'edge' ? 'panel.river.edge' : 'panel.river.wall', { side })}</strong>
          {' — '}{t(plan.reachesEdge ? 'panel.river.areaMore' : 'panel.river.area', { km2 })}
        </span>
      </label>
      {row.included ? (
        <div className="hs-river-detail">
          {large ? <p className="hs-river-warn">{t('panel.river.large')}</p> : null}
          {estimate && row.manual === null ? (
            <p className="hs-helper-text">
              {direct > 0.001 * estimate.peakM3s
                ? t('panel.river.estimate', {
                  q: fmtQ(estimate.peakM3s, locale), h: fmtQ(estimate.peakTimeSec / 3600, locale),
                  lo: fmtQ(estimate.peakM3s * ESTIMATE_RANGE[0], locale), hi: fmtQ(estimate.peakM3s * ESTIMATE_RANGE[1], locale),
                })
                : t('panel.river.noRunoff', { q: fmtQ(estimate.baseflowM3s, locale) })}
            </p>
          ) : null}
          <label className="hs-river-manual">
            <span>{t('panel.river.manual')}</span>
            <input type="text" inputMode="decimal" className="hs-text-input" value={row.manualText}
              placeholder={large ? '' : t('panel.river.manualPlaceholder')}
              aria-invalid={row.manualText.trim() !== '' && row.manual === null}
              onChange={(e) => state.setManual(plan.id, e.target.value)} />
          </label>
          {row.manual !== null ? <p className="hs-helper-text">{t('panel.river.manualUsed')}</p> : null}
          {large && row.manual === null ? <p className="hs-helper-text">{t('panel.river.largeMissing')}</p> : null}
        </div>
      ) : null}
    </li>
  );
}

function Select<T extends string>(p: { label: string; value: T; options: readonly T[]; text: (v: T) => string; onChange: (v: T) => void }) {
  return (
    <label className="hs-river-select">
      <span>{p.label}</span>
      <select className="hs-select hs-select-compact" value={p.value} onChange={(e) => p.onChange(e.target.value as T)}>
        {p.options.map((o) => <option key={o} value={o}>{p.text(o)}</option>)}
      </select>
    </label>
  );
}

/** Rivers entering from outside (estimate + override) and the downstream water level, in the online-map preview. */
export function RiverInflowPanel({ t, locale, state }: RiverInflowPanelProps) {
  const ds = state.plan?.downstream ?? null;
  return (
    <section className="hs-river" aria-labelledby="hs-river-title" data-tutorial-id="river-inflow">
      <div data-find="riverInflow">
        <span id="hs-river-title" className="hs-group-label">{t('panel.river.title')}</span>
        <p className="hs-helper-text">{t('panel.river.intro')}</p>
        {state.loading ? <p className="hs-helper-text" role="status">{t('panel.river.loading')}</p> : null}
        {state.failed ? (
          <p className="hs-river-warn" role="status">
            {t('panel.river.failed')}{' '}
            <button type="button" className="hs-btn hs-btn-compact" onClick={state.retry}>{t('panel.river.retry')}</button>
          </p>
        ) : null}
        {!state.loading && state.rows.length === 0 && !state.failed ? <p className="hs-helper-text">{t('panel.river.none')}</p> : null}
        {state.rows.length > 0 ? (
          <ul className="hs-river-list">
            {state.rows.map((r) => <RiverRowView key={r.plan.id} t={t} locale={locale} row={r} state={state} />)}
          </ul>
        ) : null}
        <details className="hs-river-precise">
          <summary>{t('panel.river.precise')}</summary>
          <div className="hs-river-precise-body">
            <Select label={t('panel.river.soil')} value={state.soil} options={SOILS} onChange={state.setSoil}
              text={(v) => t(`panel.river.soil.${v}` as TranslationKey)} />
            <Select label={t('panel.river.cover')} value={state.cover} options={COVERS} onChange={state.setCover}
              text={(v) => t(`panel.river.cover.${v}` as TranslationKey)} />
            <Select label={t('panel.river.moisture')} value={state.moisture} options={MOISTURES} onChange={state.setMoisture}
              text={(v) => t(`panel.river.moisture.${v}` as TranslationKey)} />
            <label className="hs-check-row">
              <input type="checkbox" checked={state.search === 'wide'} disabled={state.loading}
                onChange={(e) => state.setSearch(e.target.checked ? 'wide' : 'standard')} />
              <span>{t('panel.river.wide')}</span>
            </label>
            <p className="hs-v2-note">{t('panel.river.method', { cn: Math.round(state.cn) })}</p>
          </div>
        </details>
      </div>
      {ds || state.plan?.exitInside ? (
        <div data-find="riverOutflow" className="hs-river-out">
          <span className="hs-group-label">{t('panel.river.out.title')}</span>
          {state.plan?.exitInside ? <p className="hs-helper-text">{t('panel.river.out.inside')}</p> : (
            <div role="radiogroup" aria-label={t('panel.river.out.title')} className="hs-river-out-modes">
              {OUT_MODES.map((m) => (
                <label key={m} className="hs-check-row">
                  <input type="radio" name="hs-river-out" checked={state.downstreamMode === m} onChange={() => state.setDownstreamMode(m)} />
                  <span>{t(`panel.river.out.${m}` as TranslationKey)}</span>
                  {m === 'stage' && state.downstreamMode === 'stage' ? (
                    <span className="hs-river-stage">
                      <input type="number" min={0} max={20} step={0.1} className="hs-text-input" value={state.stageDepthM}
                        aria-label={t('panel.river.out.stageDepth')}
                        onChange={(e) => state.setStageDepthM(Math.min(20, Math.max(0, Number(e.target.value) || 0)))} />
                      {t('panel.river.out.stageDepth')}
                    </span>
                  ) : null}
                </label>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
}
