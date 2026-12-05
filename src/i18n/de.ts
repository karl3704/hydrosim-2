import { deCatchment } from './deCatchment';
import { deClarity } from './deClarity';
import { deCore } from './deCore';
import { deEditor } from './deEditor';
import { deInspector } from './deInspector';
import { deMap } from './deMap';
import { deMapShape } from './deMapShape';
import { deNav } from './deNav';
import { deNewMap } from './deNewMap';
import { deOpenData } from './deOpenData';
import { deRiver } from './deRiver';
import { deTutorial } from './deTutorial';
import { deV2 } from './deV2';
import { deWhy } from './deWhy';
import type { TranslationMap } from './en';

export const de: TranslationMap = {
  ...deCore,
  ...deCatchment,
  ...deClarity,
  ...deRiver,
  ...deEditor,
  ...deInspector,
  ...deMap,
  ...deMapShape,
  ...deNav,
  ...deNewMap,
  ...deOpenData,
  ...deV2,
  ...deTutorial,
  ...deWhy,
};
