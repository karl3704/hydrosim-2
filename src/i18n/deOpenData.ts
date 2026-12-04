import type { enOpenData } from './enOpenData';

/** DE strings for the v3 Open-Data soil enrichment & manual soil-override flow (Session 24). */
export const deOpenData: Record<keyof typeof enOpenData, string> = {
  'panel.openData.soilLabel': 'Bodenschichten',
  'panel.openData.soilFetchBtn': 'Boden von SoilGrids laden',
  'panel.openData.soilFetching': 'Frage SoilGrids an…',
  'panel.openData.soilRegionalHint': 'Dieses bearbeitbare regionale Bodenprofil gilt auf flachem Gelände und in Tälern; Hänge bekommen eine dünnere Variante, steile Hänge einen dünnen, steinigen Boden. Optional liefert ISRIC SoilGrids den gemessenen Boden in der Gebietsmitte.',
  'panel.openData.soilFromSoilGrids': 'Obere 2 m von ISRIC SoilGrids, gemessen in der Gebietsmitte (250-m-Raster); tieferer Fels aus dem Regionalprofil. Gilt auf flachem Gelände und in Tälern; Hänge bekommen eine dünnere, steinigere Variante.',
  'panel.openData.soilFallback.unavailable': 'SoilGrids ist gerade überlastet oder offline. Stattdessen wird das bearbeitbare Profil „{region}“ verwendet.',
  'panel.openData.soilFallback.rate_limited': 'SoilGrids begrenzt gerade die Anfragen – in einer Minute erneut versuchen. Bis dahin gilt das bearbeitbare Profil „{region}“.',
  'panel.openData.soilFallback.network': 'SoilGrids ist von diesem Browser aus nicht erreichbar. Stattdessen wird das bearbeitbare Profil „{region}“ verwendet.',
  'panel.openData.soilFallback.no_data': 'SoilGrids hat hier keine Bodendaten (Gewässer, Ortskern oder Fels). Das bearbeitbare Profil „{region}“ wird verwendet.',
  'panel.openData.soilFallback.decode': 'SoilGrids hat eine unlesbare Antwort geschickt. Stattdessen wird das bearbeitbare Profil „{region}“ verwendet.',
  'panel.openData.soilFallback.cancelled': 'SoilGrids-Anfrage abgebrochen. Das bearbeitbare Profil „{region}“ wird verwendet.',
  'panel.openData.soilRegionLabel': 'Regionalprofil',
  'panel.openData.soilRegion.alluvialValley': 'Flusstal (Lehm über Kies)',
  'panel.openData.soilRegion.clayHillslope': 'Tonhang',
  'panel.openData.soilRegion.sandyLowland': 'Sandiges Tiefland',
  'panel.openData.soilRegion.alpineThin': 'Gebirge (flachgründig, steinig)',
  'panel.openData.soilRegion.peatMoor': 'Moor (Torf)',
  'panel.openData.soilLayersSummary': '{count} Schichten von Hand anpassen',
  'panel.openData.soilEditedBadge': '{count} geändert',
  'panel.openData.soilDepthRange': '{from}–{to} m',
  'panel.openData.soilLayerAria': 'Bodenmaterial der Schicht {n}',
  'panel.openData.soilResetEdits': 'Manuelle Änderungen zurücksetzen',
  'panel.openData.soilEditableNote': 'Alle importierten Ebenen bleiben danach bearbeitbar – andere Böden (z. B. an Hängen) mit dem Boden-Pinsel malen.',
};
