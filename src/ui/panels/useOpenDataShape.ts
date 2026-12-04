import { useState } from 'react';
import { type DomainEdgeMode } from '../../core/state/domainTypes';
import { type ResampleGridPlan } from '../../io/lidarDem';
import { computeEffectiveBbox, projectLonLatToGrid } from '../../io/openData/osmGeometry';
import { type OpenDataDemFetchResult } from '../../io/openData/demFetcher';
import { type PolygonPoint } from '../../io/polygonMask';
import { applyScenarioOutline } from '../../io/scenarioOutline';
import { type ScenarioFileV1 } from '../../io/scenarioTypes';
import { type LonLat } from './BboxMapCanvas';

type PostProcess = (scenario: ScenarioFileV1, plan: ResampleGridPlan) => ScenarioFileV1;

export interface OpenDataShapeState {
  readonly shape: readonly LonLat[] | null;
  readonly edge: DomainEdgeMode;
  setShape(shape: readonly LonLat[] | null): void;
  setEdge(edge: DomainEdgeMode): void;
  /** Normalized outline on the resampled grid (fine-tuned in the preview, else projected from the map shape). */
  outlineFor(fetched: OpenDataDemFetchResult | null, plan: ResampleGridPlan | null): readonly PolygonPoint[] | null;
  setOutline(outline: readonly PolygonPoint[] | null): void;
  /** Wraps the open-data post-processor so the scenario is cut to the shape last (after OSM/soil/weather). */
  wrap(base: PostProcess | undefined, fetched: OpenDataDemFetchResult): PostProcess;
  reset(): void;
}

/** Polygon cut-out state of the online-map dialog (Session 25.1). */
export function useOpenDataShape(): OpenDataShapeState {
  const [shape, setShapeState] = useState<readonly LonLat[] | null>(null);
  /** undefined = follow the map shape; null = whole rectangle; array = fine-tuned outline. */
  const [override, setOverride] = useState<readonly PolygonPoint[] | null | undefined>(undefined);
  const [edge, setEdge] = useState<DomainEdgeMode>('outfall');

  const outlineFor = (fetched: OpenDataDemFetchResult | null, plan: ResampleGridPlan | null): readonly PolygonPoint[] | null => {
    if (override !== undefined) return override;
    if (!shape || !fetched || !plan) return null;
    const eff = computeEffectiveBbox(fetched.bbox, fetched.dem, plan.sourceCropPx);
    return shape.map((p) => projectLonLatToGrid(p, eff, 1, 1));
  };

  return {
    shape, edge, setEdge, outlineFor,
    setShape: (next) => { setShapeState(next); setOverride(undefined); },
    setOutline: (next) => setOverride(next),
    wrap: (base, fetched) => (scenario, plan) => {
      const processed = base ? base(scenario, plan) : scenario;
      const outline = outlineFor(fetched, plan);
      return outline && outline.length >= 3 ? applyScenarioOutline(processed, outline, edge) : processed;
    },
    reset: () => { setShapeState(null); setOverride(undefined); },
  };
}
