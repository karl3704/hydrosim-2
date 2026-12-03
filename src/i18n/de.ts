import { deCore } from './deCore';
import { deEditor } from './deEditor';
import { deInspector } from './deInspector';
import { deMap } from './deMap';
import { deOpenData } from './deOpenData';
import { deTutorial } from './deTutorial';
import { deV2 } from './deV2';
import type { TranslationMap } from './en';

export const de: TranslationMap = {
  ...deCore,
  ...deEditor,
  ...deInspector,
  ...deMap,
  ...deOpenData,
  ...deV2,
  ...deTutorial,
};
