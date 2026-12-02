import { describe, expect, it } from 'vitest';
import { SOIL_MATERIALS } from '../../src/core/state/soilProfiles';
import { VEGETATION_SPECS } from '../../src/core/state/vegetationSpecs';
import { de } from '../../src/i18n/de';
import { en, type TranslationKey } from '../../src/i18n/en';
import {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  createTranslator,
  formatGaugeLabel,
  getDictionary,
  isTranslationKey,
  resolveLocale,
  translate,
  translateDynamic,
} from '../../src/i18n/i18n';
import { PRESET_IDS, createPresetScenario } from '../../src/presets/presetRegistry';
import {
  BUILDING_OCCUPANCY_OPTIONS,
  DEFENCE_KIND_OPTIONS,
  EDITOR_TOOL_IDS,
  SOIL_PRESET_IDS,
} from '../../src/ui/editor/editorTypes';
import { HYETOGRAPH_PRESET_IDS } from '../../src/ui/editor/hyetographPresets';
import { SPEED_PRESETS } from '../../src/ui/formatters';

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

  it('provides EN and DE translations for every built-in preset gauge, soil material, vegetation type, tool & storm preset', () => {
    for (const presetId of PRESET_IDS) {
      const scenario = createPresetScenario(presetId, { nx: 16, ny: 16, dx: 4 });
      for (const gauge of scenario.gauges) {
        expect(isTranslationKey(gauge.labelKey), `Missing i18n key ${gauge.labelKey} (${presetId})`).toBe(true);
        expect(translateDynamic('en', gauge.labelKey)).not.toBe(gauge.labelKey);
        expect(translateDynamic('de', gauge.labelKey)).not.toBe(gauge.labelKey);
      }
    }
    for (const mat of SOIL_MATERIALS) {
      expect(isTranslationKey(mat.nameKey), `Missing soil i18n key ${mat.nameKey}`).toBe(true);
    }
    for (const veg of VEGETATION_SPECS) {
      expect(isTranslationKey(veg.nameKey), `Missing veg i18n key ${veg.nameKey}`).toBe(true);
    }
    for (const toolId of EDITOR_TOOL_IDS) {
      expect(isTranslationKey(`editor.tool.${toolId}`), `Missing tool key ${toolId}`).toBe(true);
      expect(isTranslationKey(`editor.guide.${toolId}`), `Missing tool guide key ${toolId}`).toBe(true);
    }
    for (const speed of SPEED_PRESETS) {
      expect(isTranslationKey(`sim.speed.${speed}`), `Missing speed label key ${speed}`).toBe(true);
    }
    for (const soilPreset of SOIL_PRESET_IDS) {
      expect(isTranslationKey(`editor.soil.preset.${soilPreset}`), `Missing soil preset ${soilPreset}`).toBe(true);
    }
    for (const stormPreset of HYETOGRAPH_PRESET_IDS) {
      expect(isTranslationKey(`storm.preset.${stormPreset}`), `Missing storm preset ${stormPreset}`).toBe(true);
    }
    for (const occ of BUILDING_OCCUPANCY_OPTIONS) {
      expect(isTranslationKey(`v2.occupancy.${occ}`), `Missing building occupancy ${occ}`).toBe(true);
    }
    for (const kind of DEFENCE_KIND_OPTIONS) {
      expect(isTranslationKey(`v2.defence.${kind}`), `Missing defence kind ${kind}`).toBe(true);
    }
    for (const state of ['intact', 'damaged', 'collapsed'] as const) {
      expect(isTranslationKey(`v2.state.${state}`), `Missing building state ${state}`).toBe(true);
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
    expect(translateDynamic('en', 'gauge.townCenter')).toBe('Town Floodplain Quarter');
    expect(translateDynamic('de', 'gauge.townCenter')).toBe('Auenstadt Ortskern');
    expect(translateDynamic('en', 'gauge.alpineValley')).toBe('Alpine Valley Outlet');
    expect(translateDynamic('de', 'gauge.alpineValley')).toBe('Alpiner Talauslass');
    expect(translateDynamic('de', 'Brücke Nord', 'custom-gauge-2')).toBe('Brücke Nord');
    expect(translateDynamic('en', '', 'custom-gauge-1')).toBe('custom-gauge-1');
    expect(translateDynamic('de', 'gauge.unknownKey')).toBe('gauge.unknownKey');
    expect(formatGaugeLabel('en', { id: 'custom-gauge-3', labelKey: 'gauge.customDefault' })).toBe('Custom Gauge #3');
    expect(formatGaugeLabel('de', { id: 'custom-gauge-3', labelKey: 'gauge.customDefault' })).toBe('Eigener Pegel #3');
    expect(formatGaugeLabel('de', { id: 'custom-gauge-2', labelKey: 'Brücke Nord' })).toBe('Brücke Nord');
    expect(translate('en', 'hud.curtainScale', { scale: 3 })).toBe('Soil Profile 3×');
    expect(translate('de', 'hud.curtainScale', { scale: 3 })).toBe('Bodenprofil 3×');
  });
});
