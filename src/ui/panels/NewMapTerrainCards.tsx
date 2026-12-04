import { type Translator } from '../../i18n/i18n';
import { BLANK_TERRAIN_KINDS, type BlankTerrainKind } from '../../presets/blankScenario';

/** Side-view sketch of each starting landscape (cross-section for valleys, long-section otherwise). */
const GLYPH_LINE: Readonly<Record<BlankTerrainKind, string>> = {
  flat: 'M3 16 H61',
  tilted: 'M3 6 L61 22',
  v_valley: 'M3 6 L32 23 L61 6',
  u_valley: 'M3 6 C15 8 19 21 25 21 H39 C45 21 49 8 61 6',
  hills: 'M3 17 C11 7 18 8 25 16 S41 25 49 14 S57 12 61 13',
};

function TerrainGlyph({ kind }: { readonly kind: BlankTerrainKind }) {
  const line = GLYPH_LINE[kind];
  return (
    <svg className="hs-newmap-glyph" viewBox="0 0 64 28" aria-hidden="true">
      <path d={`${line} V28 H3 Z`} className="hs-newmap-glyph-ground" />
      <path d={line} className="hs-newmap-glyph-line" fill="none" />
    </svg>
  );
}

export interface NewMapTerrainCardsProps {
  readonly t: Translator;
  readonly value: BlankTerrainKind;
  readonly seed: number;
  readonly onChange: (kind: BlankTerrainKind) => void;
  readonly onNextPattern: () => void;
}

/** Five calm radio cards; only the chosen landscape shows its one-line explanation. */
export function NewMapTerrainCards(props: NewMapTerrainCardsProps) {
  const { t, value, seed, onChange, onNextPattern } = props;
  return (
    <div className="hs-newmap-terrain">
      <div className="hs-newmap-cards" role="radiogroup" aria-label={t('panel.newMap.terrainLabel')}>
        {BLANK_TERRAIN_KINDS.map((kind) => (
          <button
            key={kind}
            type="button"
            role="radio"
            aria-checked={value === kind}
            className={`hs-newmap-card ${value === kind ? 'is-selected' : ''}`}
            onClick={() => onChange(kind)}
          >
            <TerrainGlyph kind={kind} />
            <span className="hs-newmap-card-label">{t(`panel.newMap.terrain.${kind}`)}</span>
          </button>
        ))}
      </div>
      <div className="hs-newmap-terrain-note">
        <p className="hs-helper-text">{t(`panel.newMap.terrain.${value}.hint`)}</p>
        {value === 'hills' ? (
          <button type="button" className="hs-btn hs-btn-compact" onClick={onNextPattern}>
            {t('panel.newMap.patternNext')} · {t('panel.newMap.pattern', { n: seed })}
          </button>
        ) : null}
      </div>
    </div>
  );
}
