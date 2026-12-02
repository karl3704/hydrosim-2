import { type LocalizedText, type ScenarioFileV1 } from '../io/scenarioTypes';
import { type PresetGridOverride } from './proceduralHelpers';
import { buildFloodplainLeveeScenario } from './scenarios/floodplainLevee';
import { buildForestVsUrbanScenario } from './scenarios/forestVsUrban';
import { buildPi5ValleyScenario } from './scenarios/pi5Valley';
import { buildSteepGorgeScenario } from './scenarios/steepGorge';

export const PRESET_IDS = [
  'pi5-valley-256',
  'steep-gorge',
  'forest-vs-urban',
  'floodplain-levee',
] as const;

export type PresetId = (typeof PRESET_IDS)[number];

export const DEFAULT_PRESET_ID: PresetId = 'pi5-valley-256';

export interface PresetMeta {
  readonly id: PresetId;
  readonly name: LocalizedText;
  readonly description: LocalizedText;
  readonly defaultGrid: { readonly nx: number; readonly ny: number; readonly dx: number; readonly nLayers: number };
  readonly recommendedHardware: 'pi5' | 'standard';
  readonly tags: readonly string[];
}

interface PresetEntry {
  readonly meta: PresetMeta;
  readonly build: (override?: PresetGridOverride) => ScenarioFileV1;
}

const PRESET_ENTRIES: readonly PresetEntry[] = Object.freeze([
  {
    meta: {
      id: 'pi5-valley-256',
      name: { en: 'Alluvial River Valley (Pi 5)', de: 'Auen-Flusstal (Pi 5)' },
      description: {
        en: 'Lightweight 256x256 meandering valley with forested north slope, farmland terrace, equilibrium water table, and a 90-minute design storm.',
        de: 'Ressourcenschonendes 256x256-Mäandertal mit bewaldetem Nordhang, Ackerterrasse, Grundwasser-Gleichgewicht und 90-Minuten-Starkregen.',
      },
      defaultGrid: { nx: 256, ny: 256, dx: 2, nLayers: 6 },
      recommendedHardware: 'pi5',
      tags: ['pi5', 'valley', 'baseflow', 'design-storm'],
    },
    build: buildPi5ValleyScenario,
  },
  {
    meta: {
      id: 'steep-gorge',
      name: { en: 'Steep Alpine Gorge Flash Flood', de: 'Steile Gebirgsschlucht (Sturzflut)' },
      description: {
        en: 'High-gradient V-shaped rocky gorge with a mid-canyon check-dam and an intense 30-minute convective cloudburst.',
        de: 'Steile, felsige V-Schlucht mit Geschiebesperre und intensivem 30-Minuten-Gewitterstarkregen.',
      },
      defaultGrid: { nx: 256, ny: 256, dx: 2, nLayers: 6 },
      recommendedHardware: 'pi5',
      tags: ['flash-flood', 'supercritical', 'check-dam', 'barrier'],
    },
    build: buildSteepGorgeScenario,
  },
  {
    meta: {
      id: 'forest-vs-urban',
      name: { en: 'Forest vs. Urban Twin Catchment', de: 'Wald vs. Stadt (Zwillings-Einzugsgebiet)' },
      description: {
        en: 'Two identical parallel valleys comparing mature forest interception and root infiltration against a sealed urban catchment.',
        de: 'Zwei identische Paralleltäler im Direktvergleich: alter Laubwald mit Wurzelinfiltration gegen versiegeltes Stadtgebiet.',
      },
      defaultGrid: { nx: 256, ny: 256, dx: 2, nLayers: 6 },
      recommendedHardware: 'pi5',
      tags: ['landuse', 'hydrograph', 'interception', 'urbanization'],
    },
    build: buildForestVsUrbanScenario,
  },
  {
    meta: {
      id: 'floodplain-levee',
      name: { en: 'Floodplain Levee & Retention Polder', de: 'Flussdeich & Retentionspolder' },
      description: {
        en: 'Lowland river protected by a sub-grid levee with a spillway notch into an agricultural polder under an upstream flood wave.',
        de: 'Tieflandfluss mit Sub-Grid-Deich und Überlaufschwelle in einen landwirtschaftlichen Retentionspolder bei Hochwasserwelle.',
      },
      defaultGrid: { nx: 256, ny: 256, dx: 2, nLayers: 6 },
      recommendedHardware: 'pi5',
      tags: ['levee', 'polder', 'overtopping', 'dunne'],
    },
    build: buildFloodplainLeveeScenario,
  },
]);

const ENTRY_BY_ID = new Map<string, PresetEntry>(PRESET_ENTRIES.map((e) => [e.meta.id, e]));

export function listPresets(): readonly PresetMeta[] {
  return PRESET_ENTRIES.map((e) => e.meta);
}

export function getPresetMeta(id: string): PresetMeta | undefined {
  return ENTRY_BY_ID.get(id)?.meta;
}

/** Lazily generates a deterministic ScenarioFileV1 for a built-in preset ID. */
export function createPresetScenario(id: PresetId | string, override?: PresetGridOverride): ScenarioFileV1 {
  const entry = ENTRY_BY_ID.get(id);
  if (!entry) {
    throw new RangeError(`Unknown preset id "${id}". Expected one of: ${PRESET_IDS.join(', ')}.`);
  }
  return entry.build(override);
}
