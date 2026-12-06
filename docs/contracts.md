# Module Contracts & Data Interfaces

Every module boundary enforces explicit TypeScript I/O types. Hot-path arrays are passed as **Zero-Copy TypedArray views** inside the Worker and **Double-Buffered Transferables** across Worker ↔ Main Thread.

---

## 1. Core Grid & Simulation State (`src/core/state/`)

```ts
export interface GridConfig {
  readonly nx: number;              // e.g. 256, 512, 1024 (multiple of 16)
  readonly ny: number;
  readonly dx: number;              // Cell size [m], e.g. 1, 2, 4 (fixed during run)
  readonly nLayers: number;         // Configurable 5..10 (default 6)
  readonly tileSize: 16;            // Active-tile block width/height
}

/** Zero-Copy SoA memory arena owned by SimEngine inside the Worker */
export interface SimStateArena {
  readonly config: GridConfig;
  readonly cellCount: number;       // nx * ny
  // Surface SWE (cell-centered, Float32Array[cellCount])
  readonly z: Float32Array;         // Bed elevation [m]
  readonly h: Float32Array;         // Water depth [m] (>= 0)
  readonly qx: Float32Array;        // Unit discharge x [m²/s]
  readonly qy: Float32Array;        // Unit discharge y [m²/s]
  readonly manningN: Float32Array;  // Composite hydraulic roughness
  // Sub-grid thin barriers on cell faces (Float32Array[(nx+1)*ny] / [nx*(ny+1)])
  readonly barrierX: Float32Array;  // Crest elevation [m] (-Infinity = none)
  readonly barrierY: Float32Array;
  // Subsurface multi-layer [layer * cellCount + cellIdx] (layer-major for SIMD/cache)
  readonly layerDz: Float32Array;       // Layer thickness [m]
  readonly layerPorosity: Float32Array; // φ [-]
  readonly layerKs: Float32Array;       // Saturated hydraulic conductivity [m/s]
  readonly layerTheta: Float32Array;    // Volumetric moisture θ [-]
  readonly layerMatId: Uint8Array;      // Soil material ID
  readonly cumInfil: Float32Array;      // Green-Ampt cumulative infiltration F [m]
  // Vegetation & landuse [cellCount]
  readonly landuseId: Uint8Array;
  readonly vegType: Uint8Array;
  readonly vegAge: Float32Array;        // Years (drives root macropores & height)
  readonly lai: Float32Array;           // Effective Leaf Area Index
  readonly canopyStorage: Float32Array; // Interception S_int [m]
  // Active-tile & v2 pre-hooks
  readonly activeTiles: Uint8Array;     // [(nx/16)*(ny/16)]
  readonly buildingId: Int32Array;      // -1 = none (v2 active)
  readonly snowSwe: Float32Array;       // Snow Water Equivalent [m] (v2 active)
  // Scratch buffers (reused every step — zero GC)
  readonly scratchFluxH: Float32Array;
  readonly scratchFluxQx: Float32Array;
  readonly scratchFluxQy: Float32Array;
  readonly domain: DomainSlot;          // Session 25.1: { state: DomainMaskState | null } (null = whole rectangle)
}

// Session 25.1 — map shape (src/core/state/domainTypes.ts, domainMask.ts)
export type DomainEdgeMode = 'wall' | 'outfall';
export interface DomainMaskState {
  readonly mask: Uint8Array;          // 1 inside, 0 outside [cellCount]
  readonly edge: DomainEdgeMode;
  readonly insideCount: number;
  readonly relevantTiles: Uint8Array; // tiles with inside or ring cells (rebuildActiveTiles clears all others)
  readonly drainCells: Int32Array;    // 'outfall': ring cells drained after every SWE step (booked as outflow)
}
installDomainMask(arena, mask, edge): DomainMaskState | null   // after hydrate + water table; all-inside → null
compileBoundaries(config, specs, cellMask?)                    // outside edge cells → inert wall
```

### Kernel Read/Write Ownership Matrix (Prevents Hidden Side Effects)
| Module Kernel | Reads | Mutates In-Place |
| :--- | :--- | :--- |
| `swe/stepSwe` | `z, barrierX/Y, manningN, activeTiles` | `h, qx, qy, scratch*, activeTiles` |
| `subsurface/*` | `z, layerDz, layerPorosity, layerKs, vegAge` | `h, layerTheta, cumInfil` |
| `vegetation/*` | `vegType, lai, layerDz, layerPorosity` | `canopyStorage, layerTheta, manningN` |
| `hydro/boundaries` | `z, h, qx, qy` | `h, qx, qy, MassBalanceLedger` |
| `state/domainMask` *(25.1)* | `domain.state` | install: `h, qx, qy, canopyStorage, snowSwe, cumInfil, layerTheta, layerKs` (outside), `barrierX/Y` (+∞ on `'wall'` edges except faces touching an outlet cell); per step: ring `h, qx, qy, hCarry, hPrev` (`'outfall'`, or only the `outletCells` of a `'wall'` edge — Session 25.2), `activeTiles` |
| `hydro/gauges` | `scratchFluxH` *(face fluxes)* | `GaugeReading[]` |
| `v2/buildings` | `z, h, qx, qy, buildingId` | `z (collapse pit via faceComposer), h, barrierX/Y (via faceComposer), BuildingState[]` |
| `v2/defences` | `z, landuseId, vegType, canopyStorage` | `z, barrierX/Y (via faceComposer), landuseId, vegType, vegAge, lai, manningN, h` |

---

## 2. Compute Backend & Hydrological Specs (`src/core/engine/` & `src/core/hydro/`)

```ts
export interface ComputeBackend {
  readonly id: 'cpu-ts' | 'wasm' | 'wasm-simd' | 'webgpu-swe';   // 'wasm' since Session 25; SIMD/WebGPU reserved
  init(arena: SimStateArena, boundaries: readonly BoundarySpec[]): void;
  stepSwe(arena: SimStateArena, dtMax: number): { dtUsed: number; maxVel: number; inflowM3?: number; outflowM3?: number };
  getLastStepDetails?(): { inflowM3: number; outflowM3: number };
  attachDepthCarry?(hCarry: Float32Array | null, hPrev: Float32Array | null): void;
  setSimTimeSec?(tSec: number): void;
  attachMassLedger?(ledger: MassBalanceLedger | null): void;  // boundary in/outflow booked in Float64
  markTilesPrebuilt?(): void;                                  // planner already rebuilt activeTiles
  getWetTileScanner?(): WetTileScanner | undefined;            // accelerated, logic-identical tile scan
  getHydroKernels?(): HydroKernels | undefined;                // Session 27: { rainInterception?, snowPresence? }, bit-identical to the TS loops
  dispose?(): void;
}

// Session 25 — bit-exact kernel seam (src/core/swe/sweKernelsJs.ts). `stepSwe` owns tiles, CFL clamp,
// boundary fluxes, ledger and Kahan carry; a backend swaps ONLY these O(N) loops, which MUST reproduce the
// TypeScript reference bit for bit (same op order, same Float32 rounding points, same tile/face order).
export interface SweKernels {
  readonly id: string;
  cflScan(arena, initMaxWaveSpeed, out: { maxWaveSpeed: number; maxVelSq: number }): void;
  clearScratch(arena): void;
  accumulateFluxes(arena, fluxOut): void;
  conservativeUpdate(arena, dt, hCarry?, hPrev?): number;   // clamped negative depth [m³]
  friction(arena, dt): number;                              // max post-friction |u| [m/s]
  readonly wetScanner?: WetTileScanner;
}

// Zero-copy placement of the SWE hot fields (z, h, qx, qy, manningN, barrierX/Y, activeTiles, scratch×3)
// and the engine's hCarry/hPrev in one fixed-size WebAssembly.Memory (never grown → views never detach).
export interface ArenaFieldAllocator { float32(length: number): Float32Array; uint8(length: number): Uint8Array; readonly placesCanopyFields?: boolean } // Session 27: true = lai, vegType, canopyStorage, snowSwe (+ carries) also live here
createSimStateArena(config, allocator?)          // arena.sweAllocator records it; carries use it too
hydrateScenarioToArena(scenario, { allocator? })
createWasmSweRuntime(grid): WasmSweRuntime | null // null → caller keeps CpuTsBackend
new WasmSweBackend(runtime)                       // foreign (heap) views transparently use the TS kernels

export type BoundaryType = 'open' | 'free_outfall' | 'wall' | 'inflow' | 'fixed_stage';

export interface BoundarySpec {
  readonly side: 'N' | 'S' | 'E' | 'W';
  readonly rangeStart: number;          // Cell index along side
  readonly rangeEnd: number;
  readonly type: BoundaryType;
  readonly series?: ReadonlyArray<{ tSec: number; value: number }>; // Q [m³/s] or η [m]
  // Session 25.3: 'inflow' through the map-shape wall instead of the rectangle edge (≤ 64 map cells whose
  // `side` face is a wall to an outside cell; needs a domain mask; rangeStart/rangeEnd ignored).
  readonly wallCells?: readonly number[];
  // Session 25.3: how an online-map river value was estimated (ignored by the engine). On a rain change the UI
  // recomputes `series` from it and sends the new list with SET_HYETOGRAPH.
  readonly estimate?:
    | { kind: 'inflow'; areaKm2: number; reliefM: number; cn: number; manualPeakM3s?: number }
    | { kind: 'rating'; bedZ: number; slope: number; mapAreaKm2: number; mapReliefM: number; cn: number };
}

export interface GaugeStationSpec {
  readonly id: string;
  readonly labelKey: string;
  readonly cellsA: readonly [number, number]; // Start grid coord
  readonly cellsB: readonly [number, number]; // End grid coord (rasterized to faces)
}

export interface StormHyetograph {
  readonly segments: ReadonlyArray<{
    durationSec: number;
    intensityMmPerHr: number;
    tempC: number;
  }>;
}

export interface MassBalanceLedger {
  initialStorageM3: number;             // All Float64 numbers
  currentStorageM3: number;
  cumRainM3: number;
  cumInflowM3: number;
  cumOutflowM3: number;
  cumEtM3: number;
  relativeError: number;                // Must stay < 1e-6
}
```

---

## 3. Worker ↔ Main Thread Protocol (`src/worker/`)

Double-buffered `Transferable` ping-pong (zero clone, no `SharedArrayBuffer` required):

```ts
export type WorkerCommand =
  | { type: 'LOAD_SCENARIO'; scenario: ScenarioFileV1 }
  | { type: 'SET_RUN_STATE'; running: boolean; speedMultiplier: number }
  | { type: 'STEP_ONCE'; dtMaxSec?: number }
  | { type: 'RESET_SCENARIO' }
  | { type: 'SET_COMPUTE_BACKEND'; preference: 'auto' | 'cpu-ts' }   // Session 25; applies from next load/reset
  | { type: 'SET_SEASON'; season: Season }
  | { type: 'APPLY_BRUSH'; brush: EditorBrushCommand }
  | { type: 'SET_HYETOGRAPH'; hyetograph: StormHyetograph; boundaries?: BoundarySpec[] } // 25.3: recomputed river boundaries replace all
  | { type: 'SET_BUDGET_CAP'; budgetCapEur: number | null }
  | { type: 'SET_SNOW_INIT'; snowInitMm: number }
  | { type: 'SET_ROI_CONFIG'; baseline: DamageBaselineRecord | null; returnPeriodMode: RoiReturnPeriodMode }
  | { type: 'SET_MAP_LAYER'; mode: MapLayerMode }
  | { type: 'SET_INSPECTION'; rect: ColumnRect | null }
  | { type: 'RETURN_FRAME_BUFFER'; buffers: RenderFrameTransfer }; // Ping-pong return!

export interface RenderFrameTransfer {
  readonly loadEpoch: number;                // Monotonic scenario load/reset epoch (fences stale frames)
  readonly simTimeSec: number;
  readonly terrainRevision: number;
  readonly nx: number;
  readonly ny: number;
  readonly dx: number;
  readonly edgeCurtainCols: number;          // 2 * (nx + ny)
  readonly edgeCurtainRows: number;          // nLayers (5..10)
  readonly waterDepth: Float32Array;         // Transferred ArrayBuffer [cellCount]
  readonly velX: Float32Array;               // Transferred [cellCount]
  readonly velY: Float32Array;               // Transferred [cellCount]
  readonly surfaceMoisture: Float32Array;    // θ_0 / φ_0 [0..1], Transferred [cellCount]
  readonly snowSwe: Float32Array;            // Transferred [cellCount] (copy skipped when snow-free)
  readonly hasSnow?: boolean;                // Tracks whether snowSwe contains non-zero values
  readonly edgeCurtainRgba: Uint8Array;      // 4-border geology & saturation texture [cols * rows * 4]
  readonly rainMmPerHr?: number;             // Active rainfall rate [mm/h] driving 3D precipitation streaks
  readonly airTempC?: number;                // Reference air temperature [°C] for rain/snow transition
  readonly snowRefElevationM?: number;       // Reference elevation [m] for 0.0065 °C/m lapse snowline
  readonly elevation?: Float32Array;         // One-shot: included ONLY when terrainRevision changed
  readonly landuse?: Uint8Array;             // One-shot: included ONLY when terrainRevision changed
  readonly topSoilMaterial?: Uint8Array;     // One-shot: layer-0 SoilMaterialId per cell (64 KB at 256²)
  readonly channelMask?: Uint8Array;         // One-shot: R8 river/thalweg mask (0 or 255, 64 KB at 256²)
  readonly edgeLayerDepthM?: Float32Array;   // One-shot: cumulative layer bottom depths [m] [cols * rows]
  readonly overlayScalar?: Float32Array;     // Pooled ping-pong: transferred ONLY in soilMoisture / subsurface
  readonly overlayKind?: 'rootZoneSaturation' | 'groundwaterDepthM';
  readonly bedrockDepthM?: Float32Array;     // One-shot: depth to BEDROCK [m] (-1 if absent), ONLY in subsurface
}

export type MapLayerMode = 'realistic' | 'waterways' | 'soilMoisture' | 'subsurface';
export interface ColumnRect { readonly x0: number; readonly y0: number; readonly x1: number; readonly y1: number; }
export interface StatBand { readonly mean: number; readonly min: number; readonly max: number; }
export interface ColumnProfileSnapshot {
  readonly rect: ColumnRect; readonly cellCount: number; readonly areaM2: number;
  readonly surface: {
    elevationM: StatBand; waterDepthM: StatBand; speedMs: StatBand;
    velocityXMs: number; velocityYMs: number; snowSweM: StatBand; dominantLanduse: number;
  };
  readonly layers: ReadonlyArray<{
    index: number; dominantMaterialId: number; dominantFraction: number;
    topDepthM: StatBand; thicknessM: StatBand; saturation: StatBand; ksGeoMeanMs: number;
  }>;
  readonly rootZoneSaturation: StatBand;
  readonly groundwaterDepthM: StatBand | null; readonly perchedFraction: number;
  readonly bedrockDepthM: StatBand | null;
  readonly cumInfiltrationM: StatBand; readonly infiltrationRateMmPerHr: StatBand;
}

export interface TelemetrySnapshot {
  readonly simTimeSec: number;
  readonly dtSweSec: number;
  readonly rainMmPerHr: number;
  readonly totalOutflowM3s: number;
  readonly gauges: ReadonlyArray<{ id: string; dischargeM3s: number; maxDepthM: number }>;
  readonly massBalance: MassBalanceLedger;
  readonly stepMs: number;
}
```

`FRAME` and `TELEMETRY` carry `pace?: SimPaceSnapshot` (`{ targetSpeed; achievedSpeed: number | null; busyFraction; computeLimited }`) **only while playing** (Session 24.2): measured inside the Worker over ~1 s windows; `computeLimited` = Worker busy ≥ 80 % and achieved < 85 % of target (clears at ≥ 95 % or busy < 60 %). The UI prefers it over its own EMA (`src/ui/speedPace.ts`).

Every `WorkerEvent` (`SCENARIO_LOADED`, `FRAME`, `TELEMETRY`, `RUN_STATE`, `ERROR`) carries `loadEpoch: number`. `FRAME` and `TELEMETRY` also carry optional `inspection?: ColumnProfileSnapshot | null` (throttled to `<= 4 Hz` during playback, immediate after `SET_INSPECTION`, edits, or `STEP_ONCE`). `SCENARIO_LOADED` also carries `computeEngine?: { id: 'wasm' | 'cpu-ts'; preference; fallbackReason? }` (shown in the Details drawer; `?compute=ts` in the page URL forces the TypeScript reference for before/after comparisons). Both `FrameBufferPool.release()` and `SimController` reject foreign epochs so in-flight frames across asynchronous loads/resets cannot pollute the new double-buffer pool or overwrite editor state.

---

## 4. Versioned Scenario File (`ScenarioFileV1`, `src/io/scenarioCodec.ts`)
Used uniformly for **1-click Presets**, **Teacher Save/Load JSON**, and **v3 Open-Data Imports**:
- `schemaVersion: 1`, `id`, `name: { en, de }`, `description: { en, de }`
- `grid: GridConfig`, `season: 'spring' | 'summer' | 'autumn' | 'winter'`
- `soilTemplates: SoilLayerTemplate[]` + compact base64/RLE-encoded raster overrides (elevation, landuse, soil overrides, barriers)
- `boundaries: BoundarySpec[]`, `gauges: GaugeStationSpec[]`, `hyetograph: StormHyetograph`
- `waterTableInit: { enabled: boolean; depthBelowSurfaceM: number }`
- `v2Data?: { buildings: BuildingRecordV1[]; defences: DefenceRecordV1[]; snowInitMm?: number; snowRefElevationM?: number }`
  - `DefenceRecordV1` supports all 5 v2 defence kinds (`'floodwall' | 'levee' | 'mobile_barrier' | 'retention_basin' | 'afforestation'`, plus legacy `'pump'`): optional per-face `faces?: { axis: 'x' | 'y'; x: number; y: number; crestM?: number }[]`, `heightAboveBedM`, `deployed`, `deploymentCount`, `cells`, `excavationDepthM`, `weirFaces`, `vegType`, `vegAgeYears`, and `capexOverrideEur` / `annualOpexOverrideEur`. On export, baseline pre-excavation elevation and pre-afforestation vegetation are written so re-hydration via `applyDefence` never double-excavates or loses measure state.
  - `BuildingRecordV1` *(Session 28.2, optional, visual only)*: `outlineM?: [x, y][]` = simplified real footprint as an open ring in grid metres (x = column · dx from the west edge, y = row · dx from the north edge; 3–256 points, finite, within one map width of the rectangle; Douglas–Peucker 0.35 m, ≤ 32 points, rounded to 0.1 m when imported from OSM) and `heightM?: number` (0 < h ≤ 1000 m, real height above ground). Physics, damage and the cellar always use `footprintCells`; files without the fields load unchanged and render the cell footprint. Validator: `src/io/scenarioBuildingVisuals.ts`. Over the Worker wire both fields travel only in the full building list (`V2BuildingSnapshot.outlineM/heightM`), never in live updates.
  - `V2TelemetrySnapshot` carries Worker-computed `buildings`, `defences`, `defenceLedger`, throttled `damage` (4 Hz during playback, immediate on edits/steps), `roiComparison` (time-/scenario-matched annualized or single-event ROI), and snowpack stats.
- `domain?: { maskRle: number[]; edge: 'wall' | 'outfall'; outletCells?: number[] }` *(Session 25.1; `outletCells` Session 25.2)* — `outletCells` (`'wall'` only, ≤ 512 sorted unique indices `y·nx+x` of outside cells 4-adjacent to the map, validated by `validateOutletCells`) keep the catchment outlet open: no wall on their faces to the map, drained & booked as outflow like the `'outfall'` ring; built by `applyCatchmentToScenario(scenario, mask, computeCatchmentOutlet(flowGrid, mask))` (`src/io/openData/catchmentOutlet.ts`), which also puts the `catchment-outlet` gauge first. Rest of the domain contract — free map shape: Uint8 RLE (values 0/1, exact `nx·ny`, ≥ 256 inside cells); validator `validateScenarioDomain`; hydrate installs it last; `extractScenarioFromArena` writes it back, omits mask-edge barrier faces and does not save sealed outside soil as extra columns. Built by `applyScenarioOutline(scenario, outline, edge)` (`src/io/scenarioOutline.ts`, normalized polygon → `rasterizePolygonMask`, cell centre rule; gauges completely outside are dropped) — used by the new-map wizard (`BlankMapSpec.outline/outlineEdge`, default `'outfall'`) and the online-map polygon cut-out (lon/lat shape → effective-bbox grid coordinates). Renderer: the Worker packs `landuse = 255` for outside cells (terrain discard, no trees, no picking) and zero edge-curtain depth there.
- **Device budget** *(Session 25.1, `src/presets/deviceBudget.ts`)*: `estimateDeviceBudget({ nx, ny, dx, mapCells? }, readDeviceProfile(navigator))` → memory MB vs. 25 % of `navigator.deviceMemory` (4 GB if unknown), rough speed (calibrated on Session 25/25.1 Chrome runs), warnings `memory_over | memory_tight | slow | coarse_streams | too_large`; `suggestCellSize` picks the finest cell size under 60 % memory and ≥ 20× real time. Fixed caps are gone; only the technical ceiling of 2048 cells per side remains. Wizard cell sizes 1/2/4/8/16/32 m, online grids 128²–1024²; the user may always override ("Create anyway").
- `provenance?: { source: 'procedural' | 'open-data' | 'local-lidar'; crs?: string; manualEditsApplied: boolean; layerSources?: ScenarioLayerSourcesV1 }`
  - `ScenarioLayerSourcesV1 = { elevation?, landuse?, soil?, rainfall? }`, each an `ImportedLayerSource`: `'terrarium' | 'copernicus-glo30' | 'local-lidar' | 'osm' | 'slope-default' | 'soilgrids' | 'regional' | 'manual' | 'open-meteo' | 'default-storm'` (validator rejects unknown keys/values). Written by the v3 Open-Data import (Session 24); `soil: 'manual'` means the user overrode soil layers in the staging dialog. Preserved on editor export; later brush edits are signalled by `manualEditsApplied`.
  - Open-Data DEM (`src/io/openData/copernicusCogFetcher.ts`): `'copernicus-glo30'` reads 1°×1° COGs `COP30_hh/Copernicus_DSM_10_<N|S>yy_00_<E|W>xxx_00_DEM.tif` from the key-less OpenTopography S3 mirror via HTTP `206` Range requests (ocean tiles → `404` → skipped); the custom `geotiff` client must call `fetch` as a plain function (browser `Illegal invocation` otherwise).
  - Open-Data soil (`src/io/openData/soilGridsFetcher.ts`): single best-effort ISRIC SoilGrids v2.0 point query (`sand`/`silt`/`clay`/`soc`, 6 depths to 2 m, `value=mean`, no retry loop, 12 s timeout) → USDA texture → hydraulic `SoilMaterialId` overlaid on a regional 6-layer column (`regionalSoilProfiles.ts`); every failure (`unavailable` 5xx/timeout, `rate_limited` 429, `network`/CORS, `no_data` null mask, `decode`) resolves to the editable regional column with a typed `fallbackReason`. The column is resized to `grid.nLayers` and applied **before** OSM so the urban-sealed profile derives from it.
  - New-map wizard (`src/presets/blankScenario.ts`): `buildBlankScenario(spec)` returns a validated `ScenarioFileV1` with `provenance.source: 'procedural'`, no `layerSources`, sides snapped to multiples of 16 cells (32..2048 cells, Session 25.1), `dx ∈ {1, 2, 4, 8, 16, 32}` m, east edge `free_outfall` + N/S/W `wall`, and one outlet gauge; the id is `custom-<name>-<terrain>-<nx>x<ny>[-<suffix>]`.

---

## 5. Renderer & Editor Contracts (`src/renderer/` & `src/ui/`)
- **`RendererBridge`:** `mount(canvas)`, `resize(w, h)`, `applyFrame(frame: RenderFrameTransfer): RenderFrameTransfer | null` (returns previous buffer for ping-pong), `setQualityPreset('pi5' | 'balanced' | 'high')`, `raycastCell(ndcX, ndcY): [number, number] | null`, `setSelectionRect?(rect: ColumnRect | null)`, `sampleSurface?(x, y): SurfaceProbeSample | null` (reads main-thread `FlowFieldTextures` & `TerrainMesh` with zero Worker messages), `dispose()`. The geological cross-section curtain maps `(topY - worldY) / curtainExaggeration` (explicit default `3×`, labeled in EN/DE) through the one-shot R32F `edgeLayerDepthM` texture with exact CPU mirror `resolveCurtainLayerAtDepth()`.
- **`EditorBrushCommand`:** Discriminated union for `raise_lower`, `smooth`, `carve_river`, `paint_soil`, `paint_landuse`, `place_source`, `place_gauge`, and `draw_barrier`, `place_building`. Edits apply inside the Worker (`src/worker/brushApplier.ts` & `workerRuntime.ts`), increment `terrainRevision` on terrain/landuse/soil/barrier edits, and roll back optimistically in the UI if the Worker emits `ERROR`.
