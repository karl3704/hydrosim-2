import { enCatchment } from './enCatchment';
import { enClarity } from './enClarity';
import { enCore } from './enCore';
import { enEditor } from './enEditor';
import { enInspector } from './enInspector';
import { enMap } from './enMap';
import { enMapShape } from './enMapShape';
import { enNav } from './enNav';
import { enNewMap } from './enNewMap';
import { enOpenData } from './enOpenData';
import { enRiver } from './enRiver';
import { enTutorial } from './enTutorial';
import { enV2 } from './enV2';
import { enWhy } from './enWhy';

export const en = {
  ...enCore,
  ...enCatchment,
  ...enClarity,
  ...enRiver,
  ...enEditor,
  ...enInspector,
  ...enMap,
  ...enMapShape,
  ...enNav,
  ...enNewMap,
  ...enOpenData,
  ...enV2,
  ...enTutorial,
  ...enWhy,
} as const;

export type TranslationKey = keyof typeof en;
export type TranslationMap = Record<TranslationKey, string>;
