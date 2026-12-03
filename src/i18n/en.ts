import { enCore } from './enCore';
import { enEditor } from './enEditor';
import { enMap } from './enMap';
import { enTutorial } from './enTutorial';
import { enV2 } from './enV2';

export const en = {
  ...enCore,
  ...enEditor,
  ...enMap,
  ...enV2,
  ...enTutorial,
} as const;

export type TranslationKey = keyof typeof en;
export type TranslationMap = Record<TranslationKey, string>;
