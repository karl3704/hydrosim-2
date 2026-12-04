import { cellIndex, layerIndex, type GridConfig, type SimStateArena } from '../core/state/arena';
import { SOIL_MATERIALS } from '../core/state/soilProfiles';

export function getEdgeCurtainDimensions(config: GridConfig): { readonly cols: number; readonly rows: number } {
  return { cols: 2 * (config.nx + config.ny), rows: config.nLayers };
}

function writeEdgeRgbaColumn(
  arena: SimStateArena,
  out: Uint8Array,
  col: number,
  totalCols: number,
  cellIdx: number,
): void {
  const { nLayers } = arena.config;
  const { cellCount, layerMatId, layerPorosity, layerTheta } = arena;
  for (let l = 0; l < nLayers; l++) {
    const idx = layerIndex(cellCount, l, cellIdx);
    const mat = SOIL_MATERIALS[layerMatId[idx] ?? 0] ?? SOIL_MATERIALS[0]!;
    const phi = layerPorosity[idx] ?? 0;
    const sat = phi > 0 ? Math.max(0, Math.min(1, (layerTheta[idx] ?? 0) / phi)) : 0;

    // Darken soil RGB progressively with moisture and add subtle phreatic blue tint near saturation
    const darken = 1.0 - 0.45 * sat;
    const blueBoost = sat > 0.9 ? (sat - 0.9) * 10 * 36 : 0;
    const r = Math.min(255, Math.round(((mat.colorHex >> 16) & 0xff) * darken));
    const g = Math.min(255, Math.round(((mat.colorHex >> 8) & 0xff) * darken + blueBoost * 0.35));
    const b = Math.min(255, Math.round((mat.colorHex & 0xff) * darken + blueBoost));
    const a = Math.round(sat * 255);

    const pixelOffset = (l * totalCols + col) * 4;
    out[pixelOffset] = r;
    out[pixelOffset + 1] = g;
    out[pixelOffset + 2] = b;
    out[pixelOffset + 3] = a;
  }
}

function writeEdgeDepthColumn(
  arena: SimStateArena,
  outDepthsM: Float32Array,
  col: number,
  totalCols: number,
  cellIdx: number,
): void {
  const { nLayers } = arena.config;
  const { cellCount, layerDz } = arena;
  const outside = arena.domain.state?.mask[cellIdx] === 0; // free map shape: no curtain there (Session 25.1)
  let cumulativeM = 0;
  for (let l = 0; l < nLayers; l++) {
    const dz = outside ? 0 : (layerDz[layerIndex(cellCount, l, cellIdx)] ?? 0);
    cumulativeM += dz > 0 ? dz : 0;
    outDepthsM[l * totalCols + col] = Math.fround(cumulativeM);
  }
}

function iterateEdgeCells(
  nx: number,
  ny: number,
  fn: (col: number, cellIdx: number) => void,
): void {
  let col = 0;
  for (let x = 0; x < nx; x++) fn(col++, cellIndex(nx, x, 0));
  for (let y = 0; y < ny; y++) fn(col++, cellIndex(nx, nx - 1, y));
  for (let x = 0; x < nx; x++) fn(col++, cellIndex(nx, x, ny - 1));
  for (let y = 0; y < ny; y++) fn(col++, cellIndex(nx, 0, y));
}

/** Packs the 4-border geological cross-section skirt (N, E, S, W edges x nLayers) into RGBA bytes. */
export function packEdgeCurtainRgba(arena: SimStateArena, outRgba: Uint8Array): void {
  const { nx, ny } = arena.config;
  const totalCols = 2 * (nx + ny);
  iterateEdgeCells(nx, ny, (col, cIdx) => writeEdgeRgbaColumn(arena, outRgba, col, totalCols, cIdx));
}

/**
 * Packs cumulative layer bottom depths [m] for all 4 border edges (N, E, S, W) in row-major
 * layout `[layer * totalCols + col]` matching `packEdgeCurtainRgba` for WebGL2 R32F lookup.
 */
export function packEdgeLayerDepths(arena: SimStateArena, outDepthsM: Float32Array): void {
  const { nx, ny } = arena.config;
  const totalCols = 2 * (nx + ny);
  iterateEdgeCells(nx, ny, (col, cIdx) => writeEdgeDepthColumn(arena, outDepthsM, col, totalCols, cIdx));
}
