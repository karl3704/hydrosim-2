import { deCore } from './deCore';
import { deEditor } from './deEditor';
import { deTutorial } from './deTutorial';
import { deV2 } from './deV2';
import type { TranslationMap } from './en';

export const de: TranslationMap = {
  ...deCore,
  ...deEditor,
  ...deV2,
  ...deTutorial,
};
