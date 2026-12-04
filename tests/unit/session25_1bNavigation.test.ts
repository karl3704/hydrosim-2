import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { de } from '../../src/i18n/de';
import { en } from '../../src/i18n/en';
import { enNav } from '../../src/i18n/enNav';
import { deNav } from '../../src/i18n/deNav';
import { HELP_ENTRIES, HELP_GROUPS } from '../../src/ui/help/helpEntries';

const UI_DIR = path.resolve(__dirname, '../../src/ui');

function listUiFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listUiFiles(full, out);
    else if (/\.(tsx|ts)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const UI_SOURCE = listUiFiles(UI_DIR).map((f) => fs.readFileSync(f, 'utf8')).join('\n');
const SIDEBAR_TABS = ['scenarios', 'editor', 'storm', 'impact'] as const;

describe('Session 25.1b — findability & calm navigation', () => {
  it('keeps EN/DE navigation dictionaries in strict 1:1 parity with non-empty text', () => {
    expect(Object.keys(deNav).sort()).toEqual(Object.keys(enNav).sort());
    for (const [key, value] of Object.entries({ ...enNav, ...deNav })) {
      expect(value.trim().length, key).toBeGreaterThan(0);
    }
  });

  it('gives every sidebar tab a short single-word label and a plain-language intro in both languages', () => {
    for (const dict of [en, de] as const) {
      for (const tab of SIDEBAR_TABS) {
        const label = dict[`panel.tab.${tab}` as keyof typeof dict];
        expect(label.length, `${tab} label too long for one line`).toBeLessThanOrEqual(10);
        expect(label).not.toMatch(/\s/);
        expect(dict[`nav.intro.${tab}` as keyof typeof dict].length).toBeGreaterThan(20);
      }
    }
  });

  it('lists each help entry once, with a translated label and an anchor that exists in the UI source', () => {
    const ids = HELP_ENTRIES.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    const groupIds = new Set(HELP_GROUPS.map((g) => g.id));
    for (const entry of HELP_ENTRIES) {
      expect(groupIds.has(entry.group), entry.id).toBe(true);
      expect(en[entry.labelKey].length).toBeGreaterThan(0);
      expect(de[entry.labelKey].length).toBeGreaterThan(0);
      const match = /^\[(data-find|data-tutorial-id)="([\w-]+)"\]$/.exec(entry.selector);
      expect(match, `${entry.id}: unsupported selector ${entry.selector}`).not.toBeNull();
      const [, attr, value] = match!;
      expect(UI_SOURCE.includes(`${attr}="${value}"`), `${entry.id}: ${attr}="${value}" missing in src/ui`).toBe(true);
    }
  });

  it('puts every Map-home action (new / real place / open / save) behind the single Map tab', () => {
    for (const id of ['newMap', 'onlineMap', 'openFile', 'saveFile']) {
      const entry = HELP_ENTRIES.find((e) => e.id === id);
      expect(entry?.tab, id).toBe('scenarios');
      expect(entry?.group).toBe('map');
    }
    expect(UI_SOURCE).not.toContain('hs-scenario-select');
  });

  it('keeps App.tsx within the 250-line target after the split into focused hooks', () => {
    const lines = fs.readFileSync(path.join(UI_DIR, 'App.tsx'), 'utf8').split('\n').length;
    expect(lines).toBeLessThanOrEqual(250);
  });
});
