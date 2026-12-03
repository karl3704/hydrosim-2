import type { enMap } from './enMap';

export const deMap: Record<keyof typeof enMap, string> = {
  'map.layers.aria': 'Kartenansicht wählen',
  'map.layer.realistic': 'Realistisch',
  'map.layer.realisticHint': 'Natürliche Landschaft mit glänzendem Abflussfilm und Boden-Trübung (Taste 1)',
  'map.layer.waterways': 'Wasserwege',
  'map.layer.waterwaysHint': 'Vierstufige Abfluss-Klassifikation auf hellem Geländerelief (Taste 2)',
  'map.legend.waterwaysTitle': 'Wasserwege',
  'map.legend.slopeRunoff': 'Hangabfluss',
  'map.legend.pondedRain': 'Regenstau',
  'map.legend.overbankFlood': 'Überflutung',
  'map.legend.riverChannel': 'Fluss',
  'map.legend.turbidityNote': 'Wasserfärbung rein visuell (kein Sedimentmodell).',
};
