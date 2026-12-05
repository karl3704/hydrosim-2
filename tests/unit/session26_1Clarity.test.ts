import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { de } from '../../src/i18n/de';
import { deClarity } from '../../src/i18n/deClarity';
import { en } from '../../src/i18n/en';
import { enClarity } from '../../src/i18n/enClarity';

const ROOT = path.resolve(__dirname, '../../src/ui');
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const lineCount = (rel: string): number => read(rel).split('\n').length;

describe('Session 26.1 — clarity pass part 2', () => {
  it('keeps the clarity dictionaries in EN/DE parity with real text', () => {
    expect(Object.keys(deClarity).sort()).toEqual(Object.keys(enClarity).sort());
    for (const key of Object.keys(enClarity) as (keyof typeof enClarity)[]) {
      expect(en[key].trim().length, key).toBeGreaterThan(0);
      expect(de[key].trim().length, key).toBeGreaterThan(0);
    }
  });

  it('gives the dialogs and the file-import card numbered steps and an always-visible action bar', () => {
    for (const file of ['panels/NewMapDialog.tsx', 'panels/LidarImportCard.tsx']) {
      const src = read(file);
      expect(src, file).toContain('<DialogSection');
      expect(src, file).toContain('<DialogActionBar');
    }
    expect(read('panels/NewMapDialog.tsx')).not.toContain('hs-opendata-foot');
  });

  it('numbers the sections of the Map, Edit, Weather and Results tabs', () => {
    for (const file of ['panels/ScenarioIoSection.tsx', 'panels/MapTab.tsx', 'editor/EditorToolbar.tsx', 'editor/HyetographDesigner.tsx', 'panels/V2DamageSection.tsx', 'panels/V2ImpactPanel.tsx', 'panels/V2SnowSection.tsx']) {
      expect(read(file), file).toContain('<StepTitle');
    }
    expect(read('editor/HyetographDesigner.tsx')).toContain('<TabActionBar');
    expect(read('editor/EditorToolbar.tsx')).toContain('<TabActionBar');
  });

  it('shows the reason next to every grey button of the Edit, Weather and Results tabs (not only as a tooltip)', () => {
    expect(read('editor/EditorToolbar.tsx')).toContain("aria-describedby={disabled ? 'hs-edit-why'");
    expect(read('editor/HyetographDesigner.tsx')).toContain("aria-describedby={disabled ? 'hs-storm-why'");
    expect(read('panels/V2ImpactPanel.tsx')).toContain('id="hs-baseline-why"');
    expect(read('panels/V2SnowSection.tsx')).toContain('id="hs-snow-why"');
  });

  it('draws a legend swatch for the brown official lines and offers a larger area when a catchment is clipped', () => {
    expect(read('panels/CatchmentOptions.tsx')).toContain('hs-legend-swatch');
    const pad = read('panels/CatchmentPad.tsx');
    expect(pad).toContain('panel.catchment.biggerArea');
    expect(pad).toContain('panel.catchment.warn.border.official');
  });

  it('says the dialog intro only once per stage (no repeated intro + step hint)', () => {
    const dialog = read('panels/OpenDataBboxDialog.tsx');
    expect(dialog).toContain("fetched ? null :");
    expect(dialog).not.toContain('panel.catchment.dialogStep2');
  });

  it('keeps the touched UI files inside the line budget', () => {
    for (const file of ['editor/EditorToolbar.tsx', 'editor/EditorTerrainParams.tsx', 'editor/HyetographDesigner.tsx', 'panels/NewMapDialog.tsx', 'panels/LidarImportCard.tsx', 'panels/V2ImpactPanel.tsx', 'panels/TabParts.tsx']) {
      expect(lineCount(file), file).toBeLessThanOrEqual(250);
    }
  });
});
