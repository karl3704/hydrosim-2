import { de } from './de';
import { en, type TranslationKey, type TranslationMap } from './en';

export type Locale = 'en' | 'de';
export type { TranslationKey, TranslationMap };

export const DEFAULT_LOCALE: Locale = 'en';
export const SUPPORTED_LOCALES: readonly Locale[] = ['en', 'de'] as const;
const LOCALE_STORAGE_KEY = 'hydrosim.locale';

const DICTIONARIES: Record<Locale, TranslationMap> = {
  en,
  de,
};

export function getDictionary(locale: Locale): TranslationMap {
  return DICTIONARIES[locale];
}

export function isTranslationKey(key: string): key is TranslationKey {
  return Object.prototype.hasOwnProperty.call(en, key);
}

export function resolveLocale(preferred?: string | null): Locale {
  if (!preferred) return DEFAULT_LOCALE;
  const normalized = preferred.trim().toLowerCase();
  if (normalized === 'de' || normalized.startsWith('de-')) {
    return 'de';
  }
  return 'en';
}

export function translate(
  locale: Locale,
  key: TranslationKey,
  params?: Readonly<Record<string, string | number>>,
): string {
  const template = DICTIONARIES[locale][key];
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, token: string) => {
    const value = params[token];
    return value === undefined ? match : String(value);
  });
}

/** Translates a dynamic key (such as Scenario gauge `labelKey`), falling back cleanly if unknown. */
export function translateDynamic(
  locale: Locale,
  key: string,
  fallback?: string,
  params?: Readonly<Record<string, string | number>>,
): string {
  if (isTranslationKey(key)) {
    return translate(locale, key, params);
  }
  return fallback ?? key;
}

export type Translator = (
  key: TranslationKey,
  params?: Readonly<Record<string, string | number>>,
) => string;

export function createTranslator(locale: Locale): Translator {
  return (key, params) => translate(locale, key, params);
}

export function loadInitialLocale(): Locale {
  try {
    if (typeof localStorage !== 'undefined') {
      const stored = localStorage.getItem(LOCALE_STORAGE_KEY);
      if (stored === 'en' || stored === 'de') return stored;
    }
  } catch {
    // Ignore storage restriction errors in sandboxed/private iframes
  }
  return resolveLocale(typeof navigator !== 'undefined' ? navigator.language : undefined);
}

export function persistLocale(locale: Locale): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    }
  } catch {
    // Ignore storage restriction errors
  }
}
