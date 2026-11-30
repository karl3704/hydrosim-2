import { de } from './de';
import { en, type TranslationKey, type TranslationMap } from './en';

export type Locale = 'en' | 'de';
export type { TranslationKey, TranslationMap };

export const DEFAULT_LOCALE: Locale = 'en';
export const SUPPORTED_LOCALES: readonly Locale[] = ['en', 'de'] as const;

const DICTIONARIES: Record<Locale, TranslationMap> = {
  en,
  de,
};

export function getDictionary(locale: Locale): TranslationMap {
  return DICTIONARIES[locale];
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

export type Translator = (
  key: TranslationKey,
  params?: Readonly<Record<string, string | number>>,
) => string;

export function createTranslator(locale: Locale): Translator {
  return (key, params) => translate(locale, key, params);
}
