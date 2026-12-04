import { useEffect, useMemo, useState } from 'react';
import { type StormHyetograph } from '../../core/hydro/hyetograph';
import { type ResampleGridPlan } from '../../io/lidarImport';
import { type FlowGrid } from '../../io/openData/catchmentDelineation';
import { computeEffectiveBbox, type OpenDataDemFetchResult } from '../../io/openData/demFetcher';
import {
  applyRiverBoundaries, buildRiverBoundarySpecs, estimateFor, inflowSeriesFor, isLargeRiver,
  type DownstreamMode, type PlannedInflow,
} from '../../io/openData/riverBoundaries';
import { planRivers, type RiverPlan } from '../../io/openData/riverInflowPlan';
import {
  curveNumber, type AntecedentMoisture, type HydrologicSoilGroup, type InflowEstimate, type UpstreamCover,
} from '../../io/openData/scsRunoff';
import { fetchUpstreamDem, type UpstreamDem, type UpstreamSearch } from '../../io/openData/upstreamDem';
import { type ScenarioFileV1 } from '../../io/scenarioTypes';

type PostProcess = (scenario: ScenarioFileV1, plan: ResampleGridPlan) => ScenarioFileV1;

export interface RiverRow {
  readonly plan: PlannedInflow;
  readonly estimate: InflowEstimate | null;
  readonly large: boolean;
  readonly included: boolean;
  /** Raw text of the manual peak field ('' = use the estimate). */
  readonly manualText: string;
  /** Parsed manual peak [m³/s], null if empty or invalid. */
  readonly manual: number | null;
}

export interface RiverInflowState {
  readonly loading: boolean;
  readonly failed: boolean;
  readonly search: UpstreamSearch;
  readonly rows: readonly RiverRow[];
  readonly plan: RiverPlan | null;
  readonly soil: HydrologicSoilGroup;
  readonly cover: UpstreamCover;
  readonly moisture: AntecedentMoisture;
  readonly cn: number;
  readonly downstreamMode: DownstreamMode;
  readonly stageDepthM: number;
  setSearch(s: UpstreamSearch): void;
  setSoil(s: HydrologicSoilGroup): void;
  setCover(c: UpstreamCover): void;
  setMoisture(m: AntecedentMoisture): void;
  setIncluded(id: string, on: boolean): void;
  setManual(id: string, text: string): void;
  setDownstreamMode(m: DownstreamMode): void;
  setStageDepthM(m: number): void;
  retry(): void;
  /** Adds the inflow and downstream boundaries after all other post-processing (uses the final storm). */
  wrap(base: PostProcess): PostProcess;
}

export function parseDischarge(text: string): number | null {
  const v = Number(text.trim().replace(',', '.'));
  return text.trim() !== '' && Number.isFinite(v) && v >= 0 && v <= 100_000 ? v : null;
}

export interface RiverInflowInput {
  readonly fetched: OpenDataDemFetchResult | null;
  readonly plan: ResampleGridPlan | null;
  readonly flow: FlowGrid | null;
  readonly mask: Uint8Array | null;
  readonly catchmentMainExit: number | null;
  /** Storm the import will use (Open-Meteo if included, else the default storm) — for the preview numbers. */
  readonly storm: StormHyetograph;
}

/**
 * Inflow for cut rivers in the online-map preview (Session 25.3): downloads a coarse overview around the area
 * once per download (and again for the wider search), plans entries/exit, and estimates each inflow.
 */
export function useRiverInflow(input: RiverInflowInput): RiverInflowState {
  const { fetched, plan: gridPlan, flow, mask, catchmentMainExit, storm } = input;
  const [overview, setOverview] = useState<UpstreamDem | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [search, setSearch] = useState<UpstreamSearch>('standard');
  const [attempt, setAttempt] = useState(0);
  const [soil, setSoil] = useState<HydrologicSoilGroup>('B');
  const [cover, setCover] = useState<UpstreamCover>('mixed');
  const [moisture, setMoisture] = useState<AntecedentMoisture>('normal');
  const [excluded, setExcluded] = useState<Record<string, boolean>>({});
  const [manualText, setManualText] = useState<Record<string, string>>({});
  const [downstreamMode, setDownstreamMode] = useState<DownstreamMode>('free');
  const [stageDepthM, setStageDepthM] = useState(1);

  useEffect(() => { setSearch('standard'); setExcluded({}); setManualText({}); setDownstreamMode('free'); }, [fetched]);

  useEffect(() => {
    if (!fetched) { setOverview(null); return undefined; }
    const ac = new AbortController();
    setLoading(true); setFailed(false); setOverview(null);
    // Deferred so the "looking for rivers…" note paints before the overview is delineated.
    const id = window.setTimeout(() => {
      void fetchUpstreamDem(fetched.bbox, search, { signal: ac.signal })
        .then((up) => { if (!ac.signal.aborted) setOverview(up); })
        .catch(() => { if (!ac.signal.aborted) setFailed(true); })
        .finally(() => { if (!ac.signal.aborted) setLoading(false); });
    }, 30);
    return () => { window.clearTimeout(id); ac.abort(); };
  }, [fetched, search, attempt]);

  const riverPlan = useMemo<RiverPlan | null>(() => {
    if (!fetched || !gridPlan || !flow || flow.nx !== gridPlan.nx || flow.ny !== gridPlan.ny) return null;
    const fineBbox = computeEffectiveBbox(fetched.bbox, fetched.dem, gridPlan.sourceCropPx);
    return planRivers({ flow, fineBbox, dxM: gridPlan.dx, overview, mask, catchmentMainExit });
  }, [fetched, gridPlan, flow, overview, mask, catchmentMainExit]);

  const cn = curveNumber(soil, cover, moisture);
  const rows = useMemo<RiverRow[]>(() => (riverPlan?.inflows ?? []).map((p) => {
    const text = manualText[p.id] ?? '';
    return {
      plan: p, estimate: estimateFor(p, cn, storm), large: isLargeRiver(p),
      included: excluded[p.id] !== true, manualText: text, manual: parseDischarge(text),
    };
  }), [riverPlan, cn, storm, excluded, manualText]);

  return {
    loading, failed, search, rows, plan: riverPlan, soil, cover, moisture, cn, downstreamMode, stageDepthM,
    setSearch, setSoil, setCover, setMoisture,
    setIncluded: (id, on) => setExcluded((prev) => ({ ...prev, [id]: !on })),
    setManual: (id, text) => setManualText((prev) => ({ ...prev, [id]: text })),
    setDownstreamMode, setStageDepthM, retry: () => setAttempt((a) => a + 1),
    wrap: (base) => (scenario, p) => {
      const processed = base(scenario, p);
      if (!riverPlan || !flow || processed.grid.nx !== flow.nx || processed.grid.ny !== flow.ny) return processed;
      const final = processed.hyetograph;
      const inflows = rows.filter((r) => r.included).flatMap((r) => {
        const series = inflowSeriesFor(r.plan, cn, final, r.manual);
        return series ? [{ plan: r.plan, series, manualPeakM3s: r.manual }] : [];
      });
      const ds = riverPlan.downstream ? { ...riverPlan.downstream, mode: downstreamMode, stageDepthM } : null;
      return applyRiverBoundaries(processed, buildRiverBoundarySpecs(inflows, ds, cn, final), flow).scenario;
    },
  };
}
