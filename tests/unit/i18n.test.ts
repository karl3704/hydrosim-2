import { describe, expect, it } from 'vitest';
import { de } from '../../src/i18n/de';
import { en, type TranslationKey } from '../../src/i18n/en';
import {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  createTranslator,
  getDictionary,
  isTranslationKey,
  resolveLocale,
  translate,
  translateDynamic,
} from '../../src/i18n/i18n';
import { PRESET_IDS, createPresetScenario } from '../../src/presets/presetRegistry';

function extractPlaceholders(value: string): string[] {
  const matches = value.match(/\{\w+\}/g) ?? [];
  return [...new Set(matches)].sort();
}

describe('i18n EN/DE parity and helpers', () => {
  it('has strict 1:1 key parity between en and de dictionaries', () => {
    const enKeys = Object.keys(en).sort();
    const deKeys = Object.keys(de).sort();
    expect(deKeys).toEqual(enKeys);
    expect(enKeys.length).toBeGreaterThanOrEqual(50);
  });

  it('has non-empty translations and matching interpolation placeholders for every key', () => {
    for (const key of Object.keys(en) as TranslationKey[]) {
      const enVal = en[key];
      const deVal = de[key];
      expect(enVal.trim().length, `Empty EN string for ${key}`).toBeGreaterThan(0);
      expect(deVal.trim().length, `Empty DE string for ${key}`).toBeGreaterThan(0);
      expect(extractPlaceholders(deVal), `Placeholder mismatch for ${key}`).toEqual(
        extractPlaceholders(enVal),
      );
    }
  });

  it('provides EN and DE translations for every built-in preset gauge labelKey', () => {
    for (const presetId of PRESET_IDS) {
      const scenario = createPresetScenario(presetId, { nx: 16, ny: 16, dx: 4 });
      for (const gauge of scenario.gauges) {
        expect(isTranslationKey(gauge.labelKey), `Missing i18n key ${gauge.labelKey} (${presetId})`).toBe(true);
        expect(translateDynamic('en', gauge.labelKey)).not.toBe(gauge.labelKey);
        expect(translateDynamic('de', gauge.labelKey)).not.toBe(gauge.labelKey);
      }
    }
  });

  it('resolves locale codes cleanly with EN fallback', () => {
    expect(DEFAULT_LOCALE).toBe('en');
    expect(SUPPORTED_LOCALES).toEqual(['en', 'de']);
    expect(resolveLocale('de')).toBe('de');
    expect(resolveLocale('de-DE')).toBe('de');
    expect(resolveLocale('DE-AT')).toBe('de');
    expect(resolveLocale('en-GB')).toBe('en');
    expect(resolveLocale('fr-FR')).toBe('en');
    expect(resolveLocale(undefined)).toBe('en');
  });

  it('translates, interpolates parameters, and falls back gracefully on dynamic keys', () => {
    expect(getDictionary('en')).toBe(en);
    expect(getDictionary('de')).toBe(de);
    expect(translate('en', 'sim.massError', { value: '1.2e-8' })).toBe(
      'Mass conservation error: 1.2e-8',
    );
    expect(translate('de', 'sim.massError', { value: '1.2e-8' })).toBe(
      'Massenbilanzfehler: 1.2e-8',
    );
    const tDe = createTranslator('de');
    expect(tDe('sim.reset')).toBe('Zurücksetzen');
    expect(translateDynamic('de', 'gauge.polderSpill')).toBe('Polder-Überlauf');
    expect(translateDynamic('en', 'gauge.customStation', 'Custom Gauge 1')).toBe('Custom Gauge 1');
    expect(translateDynamic('de', 'gauge.unknownKey')).toBe('gauge.unknownKey');
  });
});
