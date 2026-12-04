import { type Translator } from '../../i18n/i18n';

export interface UndergroundButtonProps {
  readonly t: Translator;
  readonly onClick: () => void;
}

/** Always-visible doorway to the soil-column inspector (clicking the landscape works too). */
export function UndergroundButton(props: UndergroundButtonProps) {
  const { t, onClick } = props;
  return (
    <button
      type="button"
      className="hs-btn hs-underground-btn"
      data-find="underground"
      data-tutorial-id="underground"
      title={t('nav.underground.title')}
      onClick={onClick}
    >
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        <path d="M2 4.5h12M2 4.5v8h12v-8M5 8h6M5 10.5h6" />
      </svg>
      <span>{t('nav.underground.button')}</span>
    </button>
  );
}
