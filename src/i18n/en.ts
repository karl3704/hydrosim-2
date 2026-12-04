import { enCatchment } from './enCatchment';
import { enCore } from './enCore';
import { enEditor } from './enEditor';
import { enInspector } from './enInspector';
import { enMap } from './enMap';
import { enMapShape } from './enMapShape';
import { enNav } from './enNav';
import { enNewMap } from './enNewMap';
import { enOpenData } from './enOpenData';
import { enTutorial } from './enTutorial';
import { enV2 } from './enV2';

export const en = {
  ...enCore,
  ...enCatchment,
  ...enEditor,
  ...enInspector,
  ...enMap,
  ...enMapShape,
  ...enNav,
  ...enNewMap,
  ...enOpenData,
  ...enV2,
  ...enTutorial,
} as const;

export type TranslationKey = keyof typeof en;
export type TranslationMap = Record<TranslationKey, string>;
