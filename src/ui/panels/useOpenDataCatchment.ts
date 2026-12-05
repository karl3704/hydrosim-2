import { useEffect, useMemo, useRef, useState } from 'react';
import { resampleAndCropDem, type ResampleGridPlan } from '../../io/lidarImport';
import { type OpenDataDemFetchResult } from '../../io/openData/demFetcher';
import { buildFlowGrid, snapToDrawnStream, upstreamMask, type FlowGrid } from '../../io/openData/catchmentDelineation';
import { streamCellThreshold } from './catchmentPadDraw';
import { applyCatchmentToScenario, computeCatchmentOutlet, type CatchmentOutlet } from '../../io/openData/catchmentOutlet';
import { brushMask, partitionSubCatchments, resampleMask, type SubCatchmentPartition } from '../../io/openData/subCatchments';
import { MIN_DOMAIN_CELLS } from '../../io/scenarioDomain';
import { type ScenarioFileV1 } from '../../io/scenarioTypes';
import { useOfficialCatchment, type OfficialCatchmentView } from './useOfficialCatchment';

export type CatchmentTool = 'outlet' | 'pieces' | 'grow' | 'shrink';
type PostProcess = (scenario: ScenarioFileV1, plan: ResampleGridPlan) => ScenarioFileV1;

interface StoredMask { readonly mask: Uint8Array; readonly nx: number; readonly ny: number }

export interface OpenDataCatchmentState {
  readonly flow: FlowGrid | null;
  readonly computing: boolean;
  /** Catchment mask on the flow grid, or null before the first click. */
  readonly mask: Uint8Array | null;
  readonly outlet: CatchmentOutlet | null;
  readonly cellAreaKm2: number;
  readonly tool: CatchmentTool;
  readonly subOn: boolean;
  readonly thresholdKm2: number;
  readonly partition: SubCatchmentPartition | null;
  /** 'too_small' = fewer than MIN_DOMAIN_CELLS cells; the import button stays disabled. */
  readonly problem: 'too_small' | null;
  /** Set when a click tried to add a part that does not touch the area (it would become a closed island). */
  readonly notTouching: boolean;
  /** Official boundaries (USA: USGS NLDI basin; Baden-Württemberg: LUBW basins) — Session 26. */
  readonly official: OfficialCatchmentView;
  setOfficialOn(on: boolean): void;
  setTool(tool: CatchmentTool): void;
  setSubOn(on: boolean): void;
  setThresholdKm2(km2: number): void;
  /** Click / drag on the pad at grid coordinates (cell units). */
  pointAt(gx: number, gy: number, dragging: boolean): void;
  clear(): void;
  /** Cuts the built scenario to the catchment (after OSM/soil/weather post-processing). */
  wrap(base: PostProcess): PostProcess;
}

/**
 * Catchment state of the online-map preview (Session 25.2): the elevation is resampled exactly like the import
 * (same grid), delineated once per grid size, and the edited mask survives grid-size changes (nearest resample).
 */
export function useOpenDataCatchment(
  fetched: OpenDataDemFetchResult | null, plan: ResampleGridPlan | null, targetSize: number, enabled: boolean,
): OpenDataCatchmentState {
  const [flow, setFlow] = useState<FlowGrid | null>(null);
  const [computing, setComputing] = useState(false);
  const [stored, setStored] = useState<StoredMask | null>(null);
  const [tool, setTool] = useState<CatchmentTool>('outlet');
  const [subOn, setSubOn] = useState(false);
  const [thresholdKm2, setThresholdKm2] = useState(0);
  const [notTouching, setNotTouching] = useState(false);
  const [outletCell, setOutletCell] = useState<number | null>(null);
  const pickRef = useRef(0);
  const official = useOfficialCatchment(fetched, plan);

  useEffect(() => {
    // Also needed outside catchment mode: rivers entering / leaving the rectangle (Session 25.3).
    if (!fetched || !plan) { setFlow(null); return undefined; }
    setComputing(true);
    // Deferred so the "calculating…" note paints before the (≤ ~1 s at 1024²) delineation runs.
    const id = window.setTimeout(() => {
      const dem = resampleAndCropDem(fetched.dem, { targetSize, resampleMode: 'bilinear' });
      setFlow(buildFlowGrid(dem.elevation, dem.nx, dem.ny));
      setComputing(false);
    }, 30);
    return () => window.clearTimeout(id);
  }, [fetched, plan, targetSize]);

  useEffect(() => { setStored(null); setSubOn(false); setThresholdKm2(0); setTool('outlet'); setOutletCell(null); }, [fetched]);

  const cellAreaKm2 = plan ? (plan.dx * plan.dx) / 1e6 : 0;
  const mask = useMemo(() => {
    if (!flow || !stored) return null;
    return resampleMask(stored.mask, stored.nx, stored.ny, flow.nx, flow.ny);
  }, [flow, stored]);
  const outlet = useMemo(() => (flow && mask ? computeCatchmentOutlet(flow, mask) : null), [flow, mask]);

  const defaultThreshold = flow ? Math.max(cellAreaKm2 * 40, (flow.nx * flow.ny * cellAreaKm2) / 60) : 0;
  const effectiveThreshold = thresholdKm2 > 0 ? thresholdKm2 : defaultThreshold;
  const partition = useMemo(() => (flow && subOn && cellAreaKm2 > 0
    ? partitionSubCatchments(flow, effectiveThreshold / cellAreaKm2) : null), [flow, subOn, effectiveThreshold, cellAreaKm2]);

  const store = (next: Uint8Array): void => { if (flow) { setStored({ mask: next, nx: flow.nx, ny: flow.ny }); setNotTouching(false); } };

  /** Computed catchment at `cell`; swapped for the official one when it arrives (only if no newer pick came). */
  const pickOutlet = (cell: number, useOfficial: boolean): void => {
    if (!flow) return;
    const computed = upstreamMask(flow, cell);
    const pick = ++pickRef.current;
    setOutletCell(cell);
    store(computed);
    if (!useOfficial) return;
    const { nx, ny } = flow;
    void official.resolve(computed, cell, nx, ny).then((m) => {
      if (m && pick === pickRef.current) setStored({ mask: m, nx, ny });
    });
  };

  const pointAt = (gx: number, gy: number, dragging: boolean): void => {
    if (!flow) return;
    const { nx, ny } = flow;
    const cx = Math.min(nx - 1, Math.max(0, Math.floor(gx)));
    const cy = Math.min(ny - 1, Math.max(0, Math.floor(gy)));
    if (tool === 'outlet') {
      if (dragging) return;
      // ~6 % of the preview side (≈ 20 px on the 320 px pad) finds the nearest blue line when the click misses it.
      const streamCells = streamCellThreshold(nx, ny, partition !== null, effectiveThreshold, cellAreaKm2);
      pickOutlet(snapToDrawnStream(flow, cx, cy, streamCells, Math.max(4, Math.round(nx / 16)),
        Math.max(3, Math.round(nx / 64))), official.view.on);
    } else if (tool === 'pieces') {
      if (dragging || !partition) return;
      const label = partition.labels[cy * nx + cx]!;
      if (label < 0) return;
      const base = mask ?? new Uint8Array(nx * ny);
      let inside = 0;
      for (let i = 0; i < base.length; i++) if (partition.labels[i] === label && base[i] === 1) inside++;
      const value = 2 * inside >= partition.sizes[label]! ? 0 : 1; // mostly inside → remove, else add
      // Only neighbouring parts join: a far part would be a closed island without an outlet (Session 25.4).
      if (value === 1 && mask && !partTouchesMask(partition.labels, label, mask, nx, ny)) { setNotTouching(true); return; }
      const next = Uint8Array.from(base);
      for (let i = 0; i < next.length; i++) if (partition.labels[i] === label) next[i] = value;
      store(next);
    } else if (mask) {
      store(brushMask(mask, nx, ny, gx, gy, Math.max(1.5, nx / 48), tool === 'grow' ? 1 : 0));
    }
  };

  let insideCount = 0;
  if (mask) for (let i = 0; i < mask.length; i++) insideCount += mask[i]!;
  const problem = mask && insideCount < MIN_DOMAIN_CELLS ? 'too_small' : null;

  return {
    flow, computing, mask, outlet, cellAreaKm2, tool, subOn, thresholdKm2: effectiveThreshold, partition, problem, notTouching,
    official: official.view,
    setOfficialOn: (on) => {
      official.setOn(on);
      if (outletCell !== null) pickOutlet(outletCell, on);
      else pickRef.current++;
    },
    setTool, setThresholdKm2,
    setSubOn: (on) => { setSubOn(on); if (!on && tool === 'pieces') setTool('outlet'); if (on) setTool('pieces'); },
    pointAt,
    clear: () => { pickRef.current++; setStored(null); setOutletCell(null); setTool('outlet'); },
    wrap: (base) => (scenario, p) => {
      const processed = base(scenario, p);
      if (!enabled || !mask || !flow || problem) return processed;
      const { nx, ny } = processed.grid;
      if (nx === flow.nx && ny === flow.ny) return applyCatchmentToScenario(processed, mask, outlet ?? computeCatchmentOutlet(flow, mask));
      return processed; // grid mismatch cannot happen (same resample plan); never cut a wrong-sized mask
    },
  };
}

/** True when a cell of sub-catchment `label` shares an edge with a cell inside `mask`. */
export function partTouchesMask(labels: Int32Array, label: number, mask: Uint8Array, nx: number, ny: number): boolean {
  for (let i = 0; i < labels.length; i++) {
    if (labels[i] !== label) continue;
    const x = i % nx; const y = (i - x) / nx;
    if ((x > 0 && mask[i - 1] === 1) || (x + 1 < nx && mask[i + 1] === 1)
      || (y > 0 && mask[i - nx] === 1) || (y + 1 < ny && mask[i + nx] === 1)) return true;
  }
  return false;
}
