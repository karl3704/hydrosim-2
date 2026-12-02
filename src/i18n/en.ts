import { enCore } from './enCore';
import { enEditor } from './enEditor';
import { enV2 } from './enV2';

export const en = {
  ...enCore,
  ...enEditor,
  ...enV2,
} as const;

export type TranslationKey = keyof typeof en;
export type TranslationMap = Record<TranslationKey, string>;
