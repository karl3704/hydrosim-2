import { useCallback, useMemo, useRef, useState } from 'react';
import { type SoilLayerTemplate, type SoilMaterialId } from '../../core/state/soilProfiles';
import {
  buildRegionalSoilEnrichment,
  buildSoilColumnFromSamples,
  getRegionalSoilColumn,
  resolveSoilEnrichment,
  suggestRegionalSoilProfile,
  type RegionalSoilProfileId,
  type SoilEnrichment,
} from '../../io/openData/demFetcher';

/** Staging state of the soil layer: source result + per-layer manual overrides. */
export interface OpenDataSoilState {
  readonly base: SoilEnrichment;
  /** Effective column after manual overrides (what will be imported). */
  readonly column: readonly SoilLayerTemplate[];
  readonly overrides: ReadonlyMap<number, SoilMaterialId>;
  readonly loading: boolean;
  readonly onFetchSoilGrids: () => void;
  readonly onSelectRegional: (id: RegionalSoilProfileId) => void;
  readonly onOverrideLayer: (layerIdx: number, materialId: SoilMaterialId) => void;
  readonly onResetOverrides: () => void;
}

export interface OpenDataSoilController {
  readonly state: OpenDataSoilState;
  /** Enrichment to hand to the import post-processor (column already includes overrides). */
  readonly enrichment: SoilEnrichment;
  readonly manuallyEdited: boolean;
  /** Resets to the suggested regional profile for a newly fetched DEM (or cancels a running request). */
  readonly reset: (summary: { readonly minElevationM: number; readonly maxElevationM: number } | null) => void;
}

const DEFAULT_BASE = buildRegionalSoilEnrichment('alluvialValley');

/** Owns SoilGrids fetching (best-effort, abortable) and the manual soil-override flow of the import dialog. */
export function useOpenDataSoil(center: { readonly lat: number; readonly lon: number } | null): OpenDataSoilController {
  const [base, setBase] = useState<SoilEnrichment>(DEFAULT_BASE);
  const [overrides, setOverrides] = useState<ReadonlyMap<number, SoilMaterialId>>(new Map());
  const [loading, setLoading] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const reset = useCallback((summary: { readonly minElevationM: number; readonly maxElevationM: number } | null): void => {
    abortRef.current?.abort();
    abortRef.current = null;
    setLoading(false);
    setOverrides(new Map());
    setBase(summary ? buildRegionalSoilEnrichment(suggestRegionalSoilProfile(summary)) : DEFAULT_BASE);
  }, []);

  const onFetchSoilGrids = useCallback((): void => {
    if (!center || loading) return;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setLoading(true);
    void resolveSoilEnrichment({
      latitude: center.lat, longitude: center.lon, regionalProfileId: base.regionalProfileId, signal: ac.signal,
    })
      .then((res) => { if (!ac.signal.aborted) { setBase(res); setOverrides(new Map()); } })
      .catch(() => { /* cancelled by the user: keep the current column */ })
      .finally(() => { if (abortRef.current === ac) { abortRef.current = null; setLoading(false); } });
  }, [center, loading, base.regionalProfileId]);

  const onSelectRegional = useCallback((id: RegionalSoilProfileId): void => {
    setBase((prev) => (prev.source === 'soilgrids' && prev.profile
      ? { ...prev, regionalProfileId: id, column: buildSoilColumnFromSamples(prev.profile.samples, getRegionalSoilColumn(id)) }
      : buildRegionalSoilEnrichment(id, prev.fallbackReason)));
    setOverrides(new Map());
  }, []);

  const onOverrideLayer = useCallback((layerIdx: number, materialId: SoilMaterialId): void => {
    setOverrides((prev) => {
      const next = new Map(prev);
      if (base.column[layerIdx]?.materialId === materialId) next.delete(layerIdx);
      else next.set(layerIdx, materialId);
      return next;
    });
  }, [base.column]);

  const onResetOverrides = useCallback((): void => setOverrides(new Map()), []);

  const column = useMemo(
    () => base.column.map((layer, i) => {
      const mat = overrides.get(i);
      return mat === undefined ? layer : { ...layer, materialId: mat };
    }),
    [base.column, overrides],
  );

  return {
    state: { base, column, overrides, loading, onFetchSoilGrids, onSelectRegional, onOverrideLayer, onResetOverrides },
    enrichment: { ...base, column },
    manuallyEdited: overrides.size > 0,
    reset,
  };
}
