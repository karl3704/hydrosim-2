import {
  latToTileY,
  lonToTileX,
  mercatorMetersPerPixel,
  tileXToLon,
  tileYToLat,
  type GeoBbox,
} from '../../io/openData/geoBbox';

export const MAP_LOGICAL_W = 580;
export const MAP_LOGICAL_H = 264;
export const MAP_TILE_PX = 256;
export const MAX_MAP_TILE_CACHE = 64;

export type CachedMapTile = HTMLImageElement | 'loading' | 'failed';

function pickNiceScaleMeters(metersPerPx: number): { readonly meters: number; readonly label: string } {
  const target = metersPerPx * 84;
  const steps = [100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000];
  let best = steps[0]!;
  for (const s of steps) {
    if (s <= target) best = s;
  }
  return { meters: best, label: best >= 1000 ? `${best / 1000} km` : `${best} m` };
}

function drawGraticule(
  ctx: CanvasRenderingContext2D,
  centerTx: number,
  centerTy: number,
  zoom: number,
): void {
  ctx.fillStyle = '#ebe8df';
  ctx.fillRect(0, 0, MAP_LOGICAL_W, MAP_LOGICAL_H);

  const westLon = tileXToLon(centerTx - MAP_LOGICAL_W / (2 * MAP_TILE_PX), zoom);
  const eastLon = tileXToLon(centerTx + MAP_LOGICAL_W / (2 * MAP_TILE_PX), zoom);
  const northLat = tileYToLat(centerTy - MAP_LOGICAL_H / (2 * MAP_TILE_PX), zoom);
  const southLat = tileYToLat(centerTy + MAP_LOGICAL_H / (2 * MAP_TILE_PX), zoom);
  const spanDeg = Math.max(1e-4, eastLon - westLon);
  const stepDeg = spanDeg > 2 ? 0.5 : spanDeg > 0.5 ? 0.1 : spanDeg > 0.12 ? 0.05 : 0.01;

  ctx.strokeStyle = 'rgba(28, 37, 44, 0.10)';
  ctx.lineWidth = 1;
  ctx.fillStyle = 'rgba(65, 78, 89, 0.72)';
  ctx.font = '10px system-ui, sans-serif';

  const firstLon = Math.ceil(westLon / stepDeg) * stepDeg;
  for (let lon = firstLon; lon <= eastLon; lon += stepDeg) {
    const px = (lonToTileX(lon, zoom) - centerTx) * MAP_TILE_PX + MAP_LOGICAL_W * 0.5;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, MAP_LOGICAL_H);
    ctx.stroke();
    if (px > 34 && px < MAP_LOGICAL_W - 28) ctx.fillText(`${lon.toFixed(2)}°`, px + 3, 12);
  }
  const firstLat = Math.ceil(southLat / stepDeg) * stepDeg;
  for (let lat = firstLat; lat <= northLat; lat += stepDeg) {
    const py = (latToTileY(lat, zoom) - centerTy) * MAP_TILE_PX + MAP_LOGICAL_H * 0.5;
    ctx.beginPath();
    ctx.moveTo(0, py);
    ctx.lineTo(MAP_LOGICAL_W, py);
    ctx.stroke();
    if (py > 18 && py < MAP_LOGICAL_H - 22) ctx.fillText(`${lat.toFixed(2)}°`, 5, py - 3);
  }
}

export interface RenderBboxMapParams {
  readonly ctx: CanvasRenderingContext2D;
  readonly center: readonly [number, number];
  readonly tileZ: number;
  readonly activeBbox: GeoBbox;
  /** Optional free polygon (Session 25.1) and the corners of a polygon being drawn, both [lon, lat]. */
  readonly activeShape?: readonly (readonly [number, number])[] | null;
  readonly draftShape?: readonly (readonly [number, number])[];
  readonly tileCache: Map<string, CachedMapTile>;
  readonly onTileLoaded: () => void;
}

/** Strokes a polygon (closed & filled) or an open draft with corner dots, in canvas pixels. */
function drawShapePath(ctx: CanvasRenderingContext2D, pts: readonly (readonly [number, number])[], closed: boolean): void {
  if (pts.length === 0) return;
  ctx.save();
  ctx.beginPath();
  pts.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
  if (closed) { ctx.closePath(); ctx.fillStyle = 'rgba(22, 96, 136, 0.22)'; ctx.fill(); }
  else ctx.setLineDash([6, 4]);
  ctx.strokeStyle = '#166088'; ctx.lineWidth = 2; ctx.lineJoin = 'round'; ctx.stroke();
  ctx.setLineDash([]);
  if (!closed) {
    pts.forEach(([x, y], i) => {
      ctx.beginPath(); ctx.arc(x, y, i === 0 ? 5 : 3, 0, Math.PI * 2);
      ctx.fillStyle = i === 0 ? '#ffffff' : '#166088'; ctx.fill(); ctx.strokeStyle = '#0f4c6c'; ctx.lineWidth = 1.5; ctx.stroke();
    });
  }
  ctx.restore();
}

/** Paints offline Swiss graticule, cached OSM slippy tiles, active BBox frame, and metric scale bar. */
export function renderBboxMap(params: RenderBboxMapParams): void {
  const { ctx, center, tileZ, activeBbox, activeShape, draftShape, tileCache, onTileLoaded } = params;
  const centerTx = lonToTileX(center[0], tileZ);
  const centerTy = latToTileY(center[1], tileZ);
  drawGraticule(ctx, centerTx, centerTy, tileZ);

  const maxTileIdx = 2 ** tileZ - 1;
  const tx0 = Math.max(0, Math.floor(centerTx - MAP_LOGICAL_W / (2 * MAP_TILE_PX)) - 1);
  const tx1 = Math.min(maxTileIdx, Math.ceil(centerTx + MAP_LOGICAL_W / (2 * MAP_TILE_PX)));
  const ty0 = Math.max(0, Math.floor(centerTy - MAP_LOGICAL_H / (2 * MAP_TILE_PX)) - 1);
  const ty1 = Math.min(maxTileIdx, Math.ceil(centerTy + MAP_LOGICAL_H / (2 * MAP_TILE_PX)));

  ctx.save();
  ctx.globalAlpha = 0.88;
  for (let ty = ty0; ty <= ty1; ty++) {
    for (let tx = tx0; tx <= tx1; tx++) {
      const key = `${tileZ}/${tx}/${ty}`;
      const entry = tileCache.get(key);
      if (entry instanceof HTMLImageElement) {
        const dx = Math.round((tx - centerTx) * MAP_TILE_PX + MAP_LOGICAL_W * 0.5);
        const dy = Math.round((ty - centerTy) * MAP_TILE_PX + MAP_LOGICAL_H * 0.5);
        ctx.drawImage(entry, dx, dy, MAP_TILE_PX, MAP_TILE_PX);
      } else if (!entry && typeof Image !== 'undefined') {
        if (tileCache.size >= MAX_MAP_TILE_CACHE) {
          const oldest = tileCache.keys().next().value;
          if (oldest) tileCache.delete(oldest);
        }
        tileCache.set(key, 'loading');
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => { tileCache.set(key, img); onTileLoaded(); };
        img.onerror = () => { tileCache.set(key, 'failed'); };
        img.src = `https://tile.openstreetmap.org/${tileZ}/${tx}/${ty}.png`;
      }
    }
  }
  ctx.restore();

  const rx0 = (lonToTileX(activeBbox.west, tileZ) - centerTx) * MAP_TILE_PX + MAP_LOGICAL_W * 0.5;
  const rx1 = (lonToTileX(activeBbox.east, tileZ) - centerTx) * MAP_TILE_PX + MAP_LOGICAL_W * 0.5;
  const ry0 = (latToTileY(activeBbox.north, tileZ) - centerTy) * MAP_TILE_PX + MAP_LOGICAL_H * 0.5;
  const ry1 = (latToTileY(activeBbox.south, tileZ) - centerTy) * MAP_TILE_PX + MAP_LOGICAL_H * 0.5;
  const rw = Math.max(2, rx1 - rx0);
  const rh = Math.max(2, ry1 - ry0);

  const hasShape = !!activeShape && activeShape.length >= 3;
  ctx.fillStyle = 'rgba(22, 96, 136, 0.18)';
  if (!hasShape) ctx.fillRect(rx0, ry0, rw, rh);
  ctx.strokeStyle = '#166088';
  ctx.lineWidth = hasShape ? 1 : 2;
  if (hasShape) ctx.setLineDash([4, 4]);
  ctx.strokeRect(rx0, ry0, rw, rh);
  ctx.setLineDash([]);
  const toPx = (p: readonly [number, number]): readonly [number, number] => [
    (lonToTileX(p[0], tileZ) - centerTx) * MAP_TILE_PX + MAP_LOGICAL_W * 0.5,
    (latToTileY(p[1], tileZ) - centerTy) * MAP_TILE_PX + MAP_LOGICAL_H * 0.5,
  ];
  drawShapePath(ctx, hasShape ? activeShape.map(toPx) : [], true);
  drawShapePath(ctx, (draftShape ?? []).map(toPx), false);

  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = '#0f4c6c';
  ctx.lineWidth = 1.5;
  for (const [cx, cy] of [[rx0, ry0], [rx1, ry0], [rx0, ry1], [rx1, ry1]] as const) {
    ctx.fillRect(cx - 3.5, cy - 3.5, 7, 7);
    ctx.strokeRect(cx - 3.5, cy - 3.5, 7, 7);
  }

  const mPerPx = mercatorMetersPerPixel(center[1], tileZ);
  const scale = pickNiceScaleMeters(mPerPx);
  const barPx = Math.max(24, Math.min(120, scale.meters / mPerPx));
  ctx.fillStyle = 'rgba(248, 247, 243, 0.90)';
  ctx.fillRect(10, MAP_LOGICAL_H - 26, barPx + 14, 18);
  ctx.strokeStyle = '#1c252c';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(16, MAP_LOGICAL_H - 14);
  ctx.lineTo(16, MAP_LOGICAL_H - 11);
  ctx.lineTo(16 + barPx, MAP_LOGICAL_H - 11);
  ctx.lineTo(16 + barPx, MAP_LOGICAL_H - 14);
  ctx.stroke();
  ctx.fillStyle = '#1c252c';
  ctx.font = '600 10px system-ui, sans-serif';
  ctx.fillText(scale.label, 18, MAP_LOGICAL_H - 16);
}
