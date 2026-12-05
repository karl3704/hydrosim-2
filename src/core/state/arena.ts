import { createDomainSlot, type DomainSlot } from './domainTypes';

export const TILE_SIZE = 16 as const;
export const MIN_SUBSURFACE_LAYERS = 5;
export const MAX_SUBSURFACE_LAYERS = 10;
export const DEFAULT_SUBSURFACE_LAYERS = 6;
export const NO_BARRIER = Number.NEGATIVE_INFINITY;
export const NO_BUILDING = -1;
export const DEFAULT_MANNING_N = 0.035;

export interface GridConfig {
  readonly nx: number;
  readonly ny: number;
  readonly dx: number;
  readonly nLayers: number;
  readonly tileSize: 16;
}

export interface GridConfigInput {
  readonly nx: number;
  readonly ny: number;
  readonly dx: number;
  readonly nLayers?: number;
  readonly tileSize?: 16;
}

/** Zero-Copy SoA memory arena owned by SimEngine inside the Worker. */
export interface SimStateArena {
  readonly config: GridConfig;
  readonly cellCount: number;
  // Surface SWE (cell-centered, Float32Array[cellCount])
  readonly z: Float32Array;
  readonly h: Float32Array;
  readonly qx: Float32Array;
  readonly qy: Float32Array;
  readonly manningN: Float32Array;
  // Sub-grid thin barriers on cell faces (Float32Array[(nx+1)*ny] / [nx*(ny+1)])
  readonly barrierX: Float32Array;
  readonly barrierY: Float32Array;
  // Subsurface multi-layer [layer * cellCount + cellIdx] (layer-major)
  readonly layerDz: Float32Array;
  readonly layerPorosity: Float32Array;
  readonly layerKs: Float32Array;
  readonly layerTheta: Float32Array;
  readonly layerMatId: Uint8Array;
  readonly cumInfil: Float32Array;
  // Vegetation & landuse [cellCount]
  readonly landuseId: Uint8Array;
  readonly vegType: Uint8Array;
  readonly vegAge: Float32Array;
  readonly lai: Float32Array;
  readonly canopyStorage: Float32Array;
  // Active-tile & v2 pre-hooks
  readonly activeTiles: Uint8Array;
  readonly buildingId: Int32Array;
  readonly snowSwe: Float32Array;
  // Scratch buffers (reused every step — zero GC)
  readonly scratchFluxH: Float32Array;
  readonly scratchFluxQx: Float32Array;
  readonly scratchFluxQy: Float32Array;
  /** Allocator that placed the SWE hot fields (e.g. WebAssembly linear memory); absent = plain heap arrays. */
  readonly sweAllocator?: ArenaFieldAllocator;
  /** Map shape (Session 25.1, `domainMask.ts`): `domain.state === null` = the whole rectangle is the map. */
  readonly domain: DomainSlot;
}

/**
 * Places the SWE hot-path fields (z, h, qx, qy, manningN, barriers, activeTiles, scratch fluxes and the
 * engine's depth carries) in caller-provided memory, e.g. one WebAssembly.Memory, so a compute backend
 * can read them zero-copy. Returned views must be zero-initialised and never detached.
 */
export interface ArenaFieldAllocator {
  float32(length: number): Float32Array;
  uint8(length: number): Uint8Array;
  /** Session 27: also place the rain/canopy/snow fields (`lai`, `vegType`, `canopyStorage`, `snowSwe` + carries) here. */
  readonly placesCanopyFields?: boolean;
  /** Session 27.1: also place the soil layer fields, the moisture carries and the lateral-flow workspace here. */
  readonly placesSoilFields?: boolean;
  /** Zeroed Float64 view (needed when `placesSoilFields`). */
  float64?(length: number): Float64Array;
}

export function validateGridConfig(config: GridConfig): void {
  if (!Number.isInteger(config.nx) || config.nx <= 0 || config.nx % TILE_SIZE !== 0) {
    throw new RangeError(
      `GridConfig.nx must be a positive multiple of ${TILE_SIZE}, got ${config.nx}.`,
    );
  }
  if (!Number.isInteger(config.ny) || config.ny <= 0 || config.ny % TILE_SIZE !== 0) {
    throw new RangeError(
      `GridConfig.ny must be a positive multiple of ${TILE_SIZE}, got ${config.ny}.`,
    );
  }
  if (!Number.isFinite(config.dx) || config.dx <= 0) {
    throw new RangeError(`GridConfig.dx must be a finite positive number, got ${config.dx}.`);
  }
  if (
    !Number.isInteger(config.nLayers) ||
    config.nLayers < MIN_SUBSURFACE_LAYERS ||
    config.nLayers > MAX_SUBSURFACE_LAYERS
  ) {
    throw new RangeError(
      `GridConfig.nLayers must be an integer in [${MIN_SUBSURFACE_LAYERS}, ${MAX_SUBSURFACE_LAYERS}], got ${config.nLayers}.`,
    );
  }
  if (config.tileSize !== TILE_SIZE) {
    throw new RangeError(`GridConfig.tileSize must be ${TILE_SIZE}, got ${String(config.tileSize)}.`);
  }
}

export function createGridConfig(input: GridConfigInput): GridConfig {
  const config: GridConfig = Object.freeze({
    nx: input.nx,
    ny: input.ny,
    dx: input.dx,
    nLayers: input.nLayers ?? DEFAULT_SUBSURFACE_LAYERS,
    tileSize: input.tileSize ?? TILE_SIZE,
  });
  validateGridConfig(config);
  return config;
}

export function cellIndex(nx: number, x: number, y: number): number { return y * nx + x; }

export function layerIndex(cellCount: number, layer: number, cellIdx: number): number { return layer * cellCount + cellIdx; }

export function barrierXIndex(nx: number, faceX: number, y: number): number {
  return y * (nx + 1) + faceX;
}

export function barrierYIndex(nx: number, x: number, faceY: number): number {
  return faceY * nx + x;
}

export function createSimStateArena(configInput: GridConfig, allocator?: ArenaFieldAllocator): SimStateArena {
  const config = createGridConfig(configInput);
  const { nx, ny, nLayers } = config;
  const cellCount = nx * ny;
  const layerCells = nLayers * cellCount;
  const tileCount = (nx / TILE_SIZE) * (ny / TILE_SIZE);
  const f32 = (n: number): Float32Array => (allocator ? allocator.float32(n) : new Float32Array(n));
  const canopyAlloc = allocator?.placesCanopyFields === true ? allocator : null; // Session 27: rain kernel fields
  const soilAlloc = allocator?.placesSoilFields === true ? allocator : null; // Session 27.1: soil kernel fields
  const soilF32 = (): Float32Array => (soilAlloc ? soilAlloc.float32(layerCells) : new Float32Array(layerCells));

  const manningN = f32(cellCount);
  manningN.fill(DEFAULT_MANNING_N);
  const barrierX = f32((nx + 1) * ny);
  barrierX.fill(NO_BARRIER);
  const barrierY = f32(nx * (ny + 1));
  barrierY.fill(NO_BARRIER);
  const buildingId = new Int32Array(cellCount);
  buildingId.fill(NO_BUILDING);

  return Object.freeze({
    config,
    cellCount,
    z: f32(cellCount),
    h: f32(cellCount),
    qx: f32(cellCount),
    qy: f32(cellCount),
    manningN,
    barrierX,
    barrierY,
    layerDz: soilF32(),
    layerPorosity: soilF32(),
    layerKs: soilF32(),
    layerTheta: soilF32(),
    layerMatId: soilAlloc ? soilAlloc.uint8(layerCells) : new Uint8Array(layerCells),
    cumInfil: new Float32Array(cellCount),
    landuseId: new Uint8Array(cellCount),
    vegType: canopyAlloc ? canopyAlloc.uint8(cellCount) : new Uint8Array(cellCount),
    vegAge: new Float32Array(cellCount),
    lai: canopyAlloc ? canopyAlloc.float32(cellCount) : new Float32Array(cellCount),
    canopyStorage: canopyAlloc ? canopyAlloc.float32(cellCount) : new Float32Array(cellCount),
    activeTiles: allocator ? allocator.uint8(tileCount) : new Uint8Array(tileCount),
    buildingId,
    snowSwe: canopyAlloc ? canopyAlloc.float32(cellCount) : new Float32Array(cellCount),
    scratchFluxH: f32(cellCount),
    scratchFluxQx: f32(cellCount),
    scratchFluxQy: f32(cellCount),
    ...(allocator ? { sweAllocator: allocator } : {}),
    domain: createDomainSlot(),
  });
}

export function clearScratchBuffers(arena: SimStateArena): void {
  arena.scratchFluxH.fill(0);
  arena.scratchFluxQx.fill(0);
  arena.scratchFluxQy.fill(0);
}

/** Resets dynamic hydraulic/state fields while preserving terrain, soil, barriers, and landuse. */
export function resetDynamicState(arena: SimStateArena): void {
  arena.h.fill(0);
  arena.qx.fill(0);
  arena.qy.fill(0);
  arena.cumInfil.fill(0);
  arena.canopyStorage.fill(0);
  arena.snowSwe.fill(0);
  arena.activeTiles.fill(0);
  clearScratchBuffers(arena);
}

export function estimateArenaByteLength(config: GridConfig): number {
  validateGridConfig(config);
  const { nx, ny, nLayers } = config;
  const cellCount = nx * ny;
  const layerCells = nLayers * cellCount;
  const tileCount = (nx / TILE_SIZE) * (ny / TILE_SIZE);
  const barrierCells = (nx + 1) * ny + nx * (ny + 1);

  const perCellFloat32Count = 13; // z, h, qx, qy, manningN, cumInfil, vegAge, lai, canopyStorage, snowSwe, 3 scratch
  const perCellInt32Count = 1; // buildingId
  const perCellUint8Count = 2; // landuseId, vegType
  const perLayerBytes = 4 * Float32Array.BYTES_PER_ELEMENT + Uint8Array.BYTES_PER_ELEMENT;

  return (
    cellCount *
      (perCellFloat32Count * Float32Array.BYTES_PER_ELEMENT +
        perCellInt32Count * Int32Array.BYTES_PER_ELEMENT +
        perCellUint8Count * Uint8Array.BYTES_PER_ELEMENT) +
    barrierCells * Float32Array.BYTES_PER_ELEMENT +
    layerCells * perLayerBytes +
    tileCount * Uint8Array.BYTES_PER_ELEMENT
  );
}

const ARENA_ARRAY_FIELDS = [
  'z', 'h', 'qx', 'qy', 'manningN', 'barrierX', 'barrierY', 'layerDz', 'layerPorosity', 'layerKs', 'layerTheta',
  'layerMatId', 'cumInfil', 'landuseId', 'vegType', 'vegAge', 'lai', 'canopyStorage', 'activeTiles', 'buildingId',
  'snowSwe', 'scratchFluxH', 'scratchFluxQx', 'scratchFluxQy',
] as const satisfies readonly (keyof SimStateArena)[];

/** Bytes held by every typed array of the arena (wherever it is allocated). */
export function getArenaByteLength(arena: SimStateArena): number {
  let bytes = 0;
  for (const f of ARENA_ARRAY_FIELDS) bytes += arena[f].byteLength;
  return bytes;
}
