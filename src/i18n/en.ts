import { enCore } from './enCore';
import { enEditor } from './enEditor';

export const en = {
  ...enCore,
  ...enEditor,
} as const;

export type TranslationKey = keyof typeof en;
export type TranslationMap = Record<TranslationKey, string>;
