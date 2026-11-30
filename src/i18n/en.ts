export const en = {
  'app.title': 'HydroSim',
  'app.subtitle': '2.5D/3D Browser Hydrology & Flood Simulator',
  'app.bootstrapNotice': 'Project scaffolding ready — physics solver and 3D renderer coming in next sessions.',
  'lang.label': 'Language',
  'lang.en': 'English',
  'lang.de': 'Deutsch',
  'sim.play': 'Play',
  'sim.pause': 'Pause',
  'sim.reset': 'Reset',
  'sim.status.idle': 'Idle',
  'sim.status.running': 'Running',
  'sim.massError': 'Mass conservation error: {value}',
} as const;

export type TranslationKey = keyof typeof en;
export type TranslationMap = Record<TranslationKey, string>;
