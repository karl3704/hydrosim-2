import { deCore } from './deCore';
import { deEditor } from './deEditor';
import { deInspector } from './deInspector';
import { deMap } from './deMap';
import { deMapShape } from './deMapShape';
import { deNewMap } from './deNewMap';
import { deOpenData } from './deOpenData';
import { deTutorial } from './deTutorial';
import { deV2 } from './deV2';
import type { TranslationMap } from './en';

export const de: TranslationMap = {
  ...deCore,
  ...deEditor,
  ...deInspector,
  ...deMap,
  ...deMapShape,
  ...deNewMap,
  ...deOpenData,
  ...deV2,
  ...deTutorial,
};
