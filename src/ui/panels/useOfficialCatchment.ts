import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type ResampleGridPlan } from '../../io/lidarImport';
import { type OpenDataDemFetchResult } from '../../io/openData/demFetcher';
import { computeEffectiveBbox } from '../../io/openData/osmGeometry';
import {
  fetchLubwBasins, fetchNldiBasin, officialRegionFor, OfficialCatchmentError,
  type LubwBasins, type OfficialCatchmentFailure, type OfficialRegion,
} from '../../io/openData/officialCatchments';
import {
  basinFitsComputed, cellToLonLat, labelOfficialParts, maskToLabels, officialBasinMask, snapToOfficialParts, type OfficialPartLabels,
} from '../../io/openData/officialCatchmentMask';

export type OfficialStatus = 'idle' | 'loading' | 'ready' | 'fallback' | 'failed';

/** What the catchment options show about official boundaries (Session 26). */
export interface OfficialCatchmentView {
  /** null = no official service for this place (switch stays greyed with an honest hint). */
  readonly region: OfficialRegion | null;
  readonly on: boolean;
  readonly status: OfficialStatus;
  readonly failure: OfficialCatchmentFailure | null;
  /** Official parts in the map (Baden-Württemberg) — 0 for the USA (one basin polygon). */
  readonly partCount: number;
  readonly truncated: boolean;
  /** Baden-Württemberg: official parts on the preview grid, drawn as comparison lines (null elsewhere / off). */
  readonly labels?: OfficialPartLabels | null;
}

export interface OfficialCatchmentApi {
  readonly view: OfficialCatchmentView;
  setOn(on: boolean): void;
  /** Official mask for the catchment computed at `outletCell`, or null (then the computed one stays). */
  resolve(computed: Uint8Array, outletCell: number, nx: number, ny: number): Promise<Uint8Array | null>;
}

/** Fetches and caches official boundaries for the loaded rectangle; one request in flight at a time. */
export function useOfficialCatchment(fetched: OpenDataDemFetchResult | null, plan: ResampleGridPlan | null): OfficialCatchmentApi {
  const [on, setOn] = useState(false);
  const [status, setStatus] = useState<OfficialStatus>('idle');
  const [failure, setFailure] = useState<OfficialCatchmentFailure | null>(null);
  const [partCount, setPartCount] = useState(0);
  const [truncated, setTruncated] = useState(false);
  const [labels, setLabels] = useState<OfficialPartLabels | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const lubwRef = useRef<{ key: OpenDataDemFetchResult; basins: LubwBasins } | null>(null);
  const labelsRef = useRef<{ key: string; labels: OfficialPartLabels } | null>(null);

  const region = fetched ? officialRegionFor(fetched.bbox) : null;
  const bbox = useMemo(() => (fetched && plan ? computeEffectiveBbox(fetched.bbox, fetched.dem, plan.sourceCropPx) : null), [fetched, plan]);

  useEffect(() => {
    abortRef.current?.abort();
    setOn(false); setStatus('idle'); setFailure(null); setPartCount(0); setTruncated(false); setLabels(null);
  }, [fetched]);
  useEffect(() => () => abortRef.current?.abort(), []);

  const fail = useCallback((err: unknown): void => {
    setStatus('failed');
    setFailure(err instanceof OfficialCatchmentError ? err.reason : 'network');
  }, []);

  /** LUBW parts on an nx × ny grid (one request per downloaded area, one raster per grid size). */
  const lubwLabels = useCallback(async (nx: number, ny: number, signal: AbortSignal): Promise<OfficialPartLabels | null> => {
    if (!fetched || !bbox) return null;
    if (lubwRef.current?.key !== fetched) lubwRef.current = { key: fetched, basins: await fetchLubwBasins(fetched.bbox, { signal }) };
    const key = `${nx}x${ny}:${bbox.west},${bbox.north}`;
    if (labelsRef.current?.key !== key) labelsRef.current = { key, labels: labelOfficialParts(lubwRef.current.basins.parts, bbox, nx, ny) };
    setTruncated(lubwRef.current.basins.truncated);
    return labelsRef.current.labels;
  }, [fetched, bbox]);

  // Baden-Württemberg: show the official divides as soon as the switch is on (before the first click).
  useEffect(() => {
    if (!on || region !== 'bw' || !plan) { if (!on) setLabels(null); return undefined; }
    const ac = new AbortController();
    setStatus((s) => (s === 'idle' ? 'loading' : s));
    lubwLabels(plan.nx, plan.ny, ac.signal)
      .then((l) => { if (!ac.signal.aborted) { setLabels(l); setStatus((s) => (s === 'loading' ? 'idle' : s)); } })
      .catch((err: unknown) => { if (!ac.signal.aborted) fail(err); });
    return () => ac.abort();
  }, [on, region, plan, lubwLabels, fail]);

  const resolve = async (computed: Uint8Array, outletCell: number, nx: number, ny: number): Promise<Uint8Array | null> => {
    if (!fetched || !bbox || !region) return null;
    abortRef.current?.abort();
    const ac = new AbortController(); abortRef.current = ac;
    setStatus('loading'); setFailure(null);
    try {
      let mask: Uint8Array | null;
      if (region === 'usa') {
        const [lon, lat] = cellToLonLat(outletCell, bbox, nx, ny);
        const basin = officialBasinMask(await fetchNldiBasin(lon, lat, { signal: ac.signal }), bbox, nx, ny, computed);
        const fits = basinFitsComputed(basin, computed);
        // A misfit is still shown as a brown comparison outline; the computed boundary stays.
        setLabels(fits ? null : maskToLabels(basin));
        mask = fits ? basin : null;
        setPartCount(0);
      } else {
        const parts = await lubwLabels(nx, ny, ac.signal);
        const snapped = parts ? snapToOfficialParts(computed, parts, nx, ny, outletCell) : null;
        mask = snapped?.mask ?? null;
        setPartCount(snapped?.partCount ?? 0);
      }
      if (ac.signal.aborted) return null;
      let cells = 0;
      if (mask) for (let i = 0; i < mask.length; i++) cells += mask[i]!;
      setStatus(mask && cells > 0 ? 'ready' : 'fallback');
      return mask && cells > 0 ? mask : null;
    } catch (err) {
      if (!ac.signal.aborted) fail(err);
      return null;
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
    }
  };

  return {
    view: { region, on, status, failure, partCount, truncated, labels },
    setOn: (next) => {
      setOn(next);
      if (!next) { abortRef.current?.abort(); setStatus('idle'); setFailure(null); }
    },
    resolve,
  };
}
