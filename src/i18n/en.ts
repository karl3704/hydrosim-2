import { enCore } from './enCore';
import { enEditor } from './enEditor';
import { enInspector } from './enInspector';
import { enMap } from './enMap';
import { enTutorial } from './enTutorial';
import { enV2 } from './enV2';

export const en = {
  ...enCore,
  ...enEditor,
  ...enInspector,
  ...enMap,
  ...enV2,
  ...enTutorial,
} as const;

export type TranslationKey = keyof typeof en;
export type TranslationMap = Record<TranslationKey, string>;
