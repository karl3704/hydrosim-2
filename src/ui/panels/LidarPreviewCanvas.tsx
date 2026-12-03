import { useEffect, useRef } from 'react';
import { isDemNoData, type RawDemGrid } from '../../io/lidarDem';

export interface LidarPreviewCanvasProps {
  readonly dem: RawDemGrid;
  readonly minElevationM: number;
  readonly maxElevationM: number;
  readonly sourceCropPx: readonly [number, number, number, number];
  readonly ariaLabel: string;
}

const PREVIEW_W = 220;
const PREVIEW_H = 112;

function hypsometricRgb(t: number): readonly [number, number, number] {
  const c = Math.max(0, Math.min(1, t));
  // Warm Swiss-cartography elevation ramp: sage-low -> ochre-mid -> warm-stone -> pale-ridge
  if (c < 0.33) {
    const u = c / 0.33;
    return [
      Math.round(138 + (180 - 138) * u),
      Math.round(166 + (186 - 166) * u),
      Math.round(126 + (136 - 126) * u),
    ];
  }
  if (c < 0.68) {
    const u = (c - 0.33) / 0.35;
    return [
      Math.round(180 + (206 - 180) * u),
      Math.round(186 + (178 - 186) * u),
      Math.round(136 + (142 - 136) * u),
    ];
  }
  const u = (c - 0.68) / 0.32;
  return [
    Math.round(206 + (242 - 206) * u),
    Math.round(178 + (238 - 178) * u),
    Math.round(142 + (232 - 142) * u),
  ];
}

/** Renders a lightweight shaded-relief thumbnail of a RawDemGrid with the active crop rectangle. */
export function LidarPreviewCanvas(props: LidarPreviewCanvasProps) {
  const { dem, minElevationM, maxElevationM, sourceCropPx, ariaLabel } = props;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const img = ctx.createImageData(PREVIEW_W, PREVIEW_H);
    const px = img.data;
    const range = Math.max(1e-3, maxElevationM - minElevationM);
    const stepX = dem.width / PREVIEW_W;
    const stepY = dem.height / PREVIEW_H;

    for (let py = 0; py < PREVIEW_H; py++) {
      const sy = Math.min(dem.height - 1, Math.floor((py + 0.5) * stepY));
      const syPrev = Math.max(0, sy - 1);
      for (let pxX = 0; pxX < PREVIEW_W; pxX++) {
        const sx = Math.min(dem.width - 1, Math.floor((pxX + 0.5) * stepX));
        const sxPrev = Math.max(0, sx - 1);
        const val = dem.data[sy * dem.width + sx]!;
        const out = (py * PREVIEW_W + pxX) * 4;
        if (isDemNoData(val, dem.noDataValue)) {
          const hatch = ((pxX + py) & 4) === 0 ? 222 : 235;
          px[out] = hatch;
          px[out + 1] = hatch - 2;
          px[out + 2] = hatch - 6;
          px[out + 3] = 255;
          continue;
        }
        const t = (val - minElevationM) / range;
        const [r, g, b] = hypsometricRgb(t);
        const vL = dem.data[sy * dem.width + sxPrev]!;
        const vU = dem.data[syPrev * dem.width + sx]!;
        let shade = 1.0;
        if (!isDemNoData(vL, dem.noDataValue) && !isDemNoData(vU, dem.noDataValue)) {
          const slope = ((val - vL) + (val - vU)) / (range * 0.14);
          shade = Math.max(0.76, Math.min(1.16, 1.0 - slope * 0.18));
        }
        px[out] = Math.min(255, Math.round(r * shade));
        px[out + 1] = Math.min(255, Math.round(g * shade));
        px[out + 2] = Math.min(255, Math.round(b * shade));
        px[out + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);

    // Draw dimmed mask outside effective crop rectangle
    const [cx0, cy0, cx1, cy1] = sourceCropPx;
    const rx = (cx0 / dem.width) * PREVIEW_W;
    const ry = (cy0 / dem.height) * PREVIEW_H;
    const rw = Math.max(2, ((cx1 - cx0) / dem.width) * PREVIEW_W);
    const rh = Math.max(2, ((cy1 - cy0) / dem.height) * PREVIEW_H);

    ctx.fillStyle = 'rgba(28, 37, 44, 0.28)';
    ctx.fillRect(0, 0, PREVIEW_W, ry);
    ctx.fillRect(0, ry + rh, PREVIEW_W, PREVIEW_H - (ry + rh));
    ctx.fillRect(0, ry, rx, rh);
    ctx.fillRect(rx + rw, ry, PREVIEW_W - (rx + rw), rh);

    ctx.strokeStyle = '#166088';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(rx + 0.75, ry + 0.75, Math.max(1, rw - 1.5), Math.max(1, rh - 1.5));
  }, [dem, minElevationM, maxElevationM, sourceCropPx]);

  return (
    <canvas
      ref={canvasRef}
      width={PREVIEW_W}
      height={PREVIEW_H}
      className="hs-lidar-preview"
      aria-label={ariaLabel}
    />
  );
}
