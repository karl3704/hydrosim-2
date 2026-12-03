import { SOIL_MATERIALS, type SoilMaterialId } from '../../core/state/soilProfiles';
import { type TranslationKey } from '../../i18n/en';
import { type Locale, type Translator } from '../../i18n/i18n';
import { REGIONAL_SOIL_PROFILE_IDS, type RegionalSoilProfileId } from '../../io/openData/demFetcher';
import { type OpenDataSoilState } from './useOpenDataSoil';

export interface OpenDataSoilPanelProps {
  readonly locale: Locale;
  readonly t: Translator;
  readonly soil: OpenDataSoilState;
}

function fmtDepth(m: number, locale: Locale): string {
  const s = (Math.round(m * 100) / 100).toString();
  return locale === 'de' ? s.replace('.', ',') : s;
}

/** Soil row of the staging dialog: best-effort SoilGrids, regional fallback, and per-layer manual overrides. */
export function OpenDataSoilPanel({ locale, t, soil }: OpenDataSoilPanelProps) {
  const { base, column, overrides, loading } = soil;
  const regionalName = t(`panel.openData.soilRegion.${base.regionalProfileId}` as TranslationKey);

  let status: string;
  if (base.source === 'soilgrids') status = t('panel.openData.soilFromSoilGrids');
  else if (base.fallbackReason) status = t(`panel.openData.soilFallback.${base.fallbackReason}` as TranslationKey, { region: regionalName });
  else status = t('panel.openData.soilRegionalHint');

  let topM = 0;
  const rows = column.map((layer, i) => {
    const from = topM;
    topM += layer.thicknessM;
    return { i, layer, from, to: topM };
  });

  return (
    <div className="hs-opendata-enrich-row">
      <div className="hs-opendata-enrich-head">
        <span className="hs-field-value">{t('panel.openData.soilLabel')}</span>
        <button type="button" className="hs-btn hs-btn-compact" disabled={loading} onClick={soil.onFetchSoilGrids}>
          {loading ? t('panel.openData.soilFetching') : t('panel.openData.soilFetchBtn')}
        </button>
      </div>
      <p className={base.fallbackReason ? 'hs-helper-text hs-opendata-soil-fallback' : 'hs-helper-text'} role="status">
        {status}
      </p>
      <label className="hs-opendata-soil-region">
        <span>{t('panel.openData.soilRegionLabel')}</span>
        <select
          className="hs-select hs-select-compact"
          value={base.regionalProfileId}
          onChange={(e) => soil.onSelectRegional(e.target.value as RegionalSoilProfileId)}
        >
          {REGIONAL_SOIL_PROFILE_IDS.map((id) => (
            <option key={id} value={id}>{t(`panel.openData.soilRegion.${id}` as TranslationKey)}</option>
          ))}
        </select>
      </label>
      <details className="hs-opendata-soil-layers">
        <summary>
          {t('panel.openData.soilLayersSummary', { count: column.length })}
          {overrides.size > 0 ? ` · ${t('panel.openData.soilEditedBadge', { count: overrides.size })}` : ''}
        </summary>
        <ol className="hs-opendata-soil-list">
          {rows.map(({ i, layer, from, to }) => (
            <li key={i} className={overrides.has(i) ? 'is-edited' : undefined}>
              <span className="hs-opendata-soil-depth">
                {t('panel.openData.soilDepthRange', { from: fmtDepth(from, locale), to: fmtDepth(to, locale) })}
              </span>
              <select
                className="hs-select hs-select-compact"
                aria-label={t('panel.openData.soilLayerAria', { n: i + 1 })}
                value={layer.materialId}
                onChange={(e) => soil.onOverrideLayer(i, Number(e.target.value) as SoilMaterialId)}
              >
                {SOIL_MATERIALS.map((m) => (
                  <option key={m.id} value={m.id}>{t(m.nameKey as TranslationKey)}</option>
                ))}
              </select>
            </li>
          ))}
        </ol>
        {overrides.size > 0 ? (
          <button type="button" className="hs-btn hs-btn-compact hs-btn-ghost" onClick={soil.onResetOverrides}>
            {t('panel.openData.soilResetEdits')}
          </button>
        ) : null}
      </details>
      <p className="hs-v2-note">{t('panel.openData.soilEditableNote')}</p>
    </div>
  );
}
