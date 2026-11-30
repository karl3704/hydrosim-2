import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  SUPPORTED_LOCALES,
  createTranslator,
  resolveLocale,
  type Locale,
} from './i18n/i18n';

function BootstrapShell() {
  const [locale, setLocale] = useState<Locale>(() =>
    resolveLocale(typeof navigator !== 'undefined' ? navigator.language : undefined),
  );
  const t = createTranslator(locale);

  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', padding: '2rem', maxWidth: '48rem' }}>
      <h1>{t('app.title')}</h1>
      <p>{t('app.subtitle')}</p>
      <p>{t('app.bootstrapNotice')}</p>
      <label>
        {t('lang.label')}:{' '}
        <select
          value={locale}
          onChange={(event) => setLocale(resolveLocale(event.target.value))}
        >
          {SUPPORTED_LOCALES.map((code) => (
            <option key={code} value={code}>
              {t(`lang.${code}`)}
            </option>
          ))}
        </select>
      </label>
    </main>
  );
}

const rootElement = document.getElementById('root');
if (rootElement) {
  createRoot(rootElement).render(
    <StrictMode>
      <BootstrapShell />
    </StrictMode>,
  );
}
