import { useCallback, useEffect, useRef, useState, type PointerEvent, type WheelEvent } from 'react';
import {
  clampLat,
  clampLon,
  latToTileY,
  lonToTileX,
  tileXToLon,
  tileYToLat,
  type GeoBbox,
} from '../../io/openData/geoBbox';
import {
  MAP_LOGICAL_H,
  MAP_LOGICAL_W,
  MAP_TILE_PX,
  renderBboxMap,
  type CachedMapTile,
} from './bboxMapRender';

export type BboxMapMode = 'pan' | 'draw' | 'shape';
export type LonLat = readonly [number, number];

function boundsOf(pts: readonly LonLat[]): GeoBbox {
  const lons = pts.map((p) => p[0]); const lats = pts.map((p) => p[1]);
  return { west: Math.min(...lons), east: Math.max(...lons), south: Math.min(...lats), north: Math.max(...lats) };
}

export interface BboxMapCanvasProps {
  readonly bbox: GeoBbox;
  readonly center: readonly [number, number];
  readonly zoom: number;
  readonly mode: BboxMapMode;
  readonly ariaLabel: string;
  readonly onChangeView: (center: readonly [number, number], zoom: number) => void;
  readonly onChangeBbox: (bbox: GeoBbox) => void;
  /** Free polygon cut-out (Session 25.1): closed shape in lon/lat, or null for the plain rectangle. */
  readonly shape?: readonly LonLat[] | null;
  readonly onChangeShape?: (shape: readonly LonLat[]) => void;
}

const MIN_MAP_ZOOM = 6;
const MAX_MAP_ZOOM = 15;

/** Lightweight Web Mercator slippy map + BBox drag selector with offline graticule fallback. */
export function BboxMapCanvas(props: BboxMapCanvasProps) {
  const { bbox, center, zoom, mode, ariaLabel, onChangeView, onChangeBbox, shape, onChangeShape } = props;
  const [draftShape, setDraftShape] = useState<LonLat[]>([]);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const tileCacheRef = useRef<Map<string, CachedMapTile>>(new Map());
  const [tileTick, setTileTick] = useState(0);
  const [draftBbox, setDraftBbox] = useState<GeoBbox | null>(null);

  const dragRef = useRef<{
    readonly action: 'pan' | 'draw';
    readonly startX: number;
    readonly startY: number;
    readonly startCenterTx: number;
    readonly startCenterTy: number;
    readonly startLon: number;
    readonly startLat: number;
  } | null>(null);

  const clientToCanvasPx = useCallback((clientX: number, clientY: number): readonly [number, number] => {
    const canvas = canvasRef.current;
    if (!canvas) return [0, 0];
    const rect = canvas.getBoundingClientRect();
    const scaleX = rect.width > 0 ? MAP_LOGICAL_W / rect.width : 1;
    const scaleY = rect.height > 0 ? MAP_LOGICAL_H / rect.height : 1;
    return [(clientX - rect.left) * scaleX, (clientY - rect.top) * scaleY];
  }, []);

  const pxToLonLat = useCallback((px: number, py: number): readonly [number, number] => {
    const cTx = lonToTileX(center[0], zoom);
    const cTy = latToTileY(center[1], zoom);
    const lon = clampLon(tileXToLon(cTx + (px - MAP_LOGICAL_W * 0.5) / MAP_TILE_PX, zoom));
    const lat = clampLat(tileYToLat(cTy + (py - MAP_LOGICAL_H * 0.5) / MAP_TILE_PX, zoom));
    return [lon, lat];
  }, [center, zoom]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1;
    const targetW = Math.round(MAP_LOGICAL_W * dpr);
    const targetH = Math.round(MAP_LOGICAL_H * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    renderBboxMap({
      ctx,
      center,
      tileZ: Math.max(MIN_MAP_ZOOM, Math.min(MAX_MAP_ZOOM, Math.round(zoom))),
      activeBbox: draftBbox ?? bbox,
      activeShape: shape ?? null,
      draftShape,
      tileCache: tileCacheRef.current,
      onTileLoaded: () => setTileTick((n) => n + 1),
    });
  }, [bbox, draftBbox, shape, draftShape, center, zoom, tileTick]);

  /** Shape mode: a short click (no drag) adds a corner; clicking the first corner closes the polygon. */
  const addShapeCorner = (px: number, py: number): void => {
    const first = draftShape[0];
    if (first && draftShape.length >= 3) {
      const cTx = lonToTileX(center[0], zoom); const cTy = latToTileY(center[1], zoom);
      const fx = (lonToTileX(first[0], zoom) - cTx) * MAP_TILE_PX + MAP_LOGICAL_W * 0.5;
      const fy = (latToTileY(first[1], zoom) - cTy) * MAP_TILE_PX + MAP_LOGICAL_H * 0.5;
      if (Math.hypot(px - fx, py - fy) <= 10) { closeShape(draftShape); return; }
    }
    setDraftShape([...draftShape, pxToLonLat(px, py)]);
  };
  const closeShape = (pts: readonly LonLat[]): void => {
    setDraftShape([]);
    if (pts.length < 3 || !onChangeShape) return;
    onChangeShape(pts);
    onChangeBbox(boundsOf(pts));
  };

  const handlePointerDown = (ev: PointerEvent<HTMLCanvasElement>): void => {
    if (ev.button !== 0) return;
    ev.currentTarget.setPointerCapture(ev.pointerId);
    const [px, py] = clientToCanvasPx(ev.clientX, ev.clientY);
    const action = (mode === 'draw' || ev.shiftKey) && mode !== 'shape' ? 'draw' : 'pan';
    const [lon, lat] = pxToLonLat(px, py);
    dragRef.current = {
      action,
      startX: px,
      startY: py,
      startCenterTx: lonToTileX(center[0], zoom),
      startCenterTy: latToTileY(center[1], zoom),
      startLon: lon,
      startLat: lat,
    };
  };

  const handlePointerMove = (ev: PointerEvent<HTMLCanvasElement>): void => {
    const drag = dragRef.current;
    if (!drag) return;
    const [px, py] = clientToCanvasPx(ev.clientX, ev.clientY);
    if (drag.action === 'pan') {
      const nextTx = drag.startCenterTx - (px - drag.startX) / MAP_TILE_PX;
      const nextTy = drag.startCenterTy - (py - drag.startY) / MAP_TILE_PX;
      onChangeView([clampLon(tileXToLon(nextTx, zoom)), clampLat(tileYToLat(nextTy, zoom))], zoom);
      return;
    }
    const [lon, lat] = pxToLonLat(px, py);
    if (Math.hypot(px - drag.startX, py - drag.startY) >= 6) {
      setDraftBbox({
        west: Math.min(drag.startLon, lon),
        east: Math.max(drag.startLon, lon),
        south: Math.min(drag.startLat, lat),
        north: Math.max(drag.startLat, lat),
      });
    }
  };

  const finishDrag = (ev: PointerEvent<HTMLCanvasElement>): void => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    if (ev.currentTarget.hasPointerCapture(ev.pointerId)) {
      ev.currentTarget.releasePointerCapture(ev.pointerId);
    }
    if (drag.action === 'draw' && draftBbox) {
      onChangeBbox(draftBbox);
      setDraftBbox(null);
    }
    if (mode === 'shape' && ev.type === 'pointerup') {
      const [px, py] = clientToCanvasPx(ev.clientX, ev.clientY);
      if (Math.hypot(px - drag.startX, py - drag.startY) < 5) addShapeCorner(px, py);
    }
  };

  const handleWheel = (ev: WheelEvent<HTMLCanvasElement>): void => {
    ev.preventDefault();
    const delta = ev.deltaY < 0 ? 1 : -1;
    const nextZoom = Math.max(MIN_MAP_ZOOM, Math.min(MAX_MAP_ZOOM, Math.round(zoom) + delta));
    if (nextZoom !== zoom) onChangeView(center, nextZoom);
  };

  return (
    <canvas
      ref={canvasRef}
      className={`hs-bbox-canvas ${mode !== 'pan' ? 'is-draw' : ''}`}
      onDoubleClick={() => { if (mode === 'shape' && draftShape.length >= 3) closeShape(draftShape); }}
      aria-label={ariaLabel}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onWheel={handleWheel}
    />
  );
}
