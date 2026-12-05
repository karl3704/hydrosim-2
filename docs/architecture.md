# Architecture & System Design

## 1. Tech Stack (Cross-Platform ARM64: Win11 + Raspberry Pi 5)
- **Language & Build:** TypeScript 5.x (`strict: true`, `noUncheckedIndexedAccess`), Vite 6.x, ES Modules.
- **UI:** React 19 + lightweight CSS custom properties/modules + custom Canvas/SVG Storm Hydrograph (zero heavy charting suites). Bilingual **EN/DE** via `src/i18n/`.
- **3D Rendering:** Three.js (`WebGLRenderer`, WebGL2 context — rock-solid on Win11 ARM64, Pi 5 Chromium/VideoCore VII, Chromebooks, Safari, Firefox).
- **Testing & Quality (Node-only):** Vitest (unit + physics benchmarks), ESLint (import boundaries, file-size cap ≤ 350 lines), `tsc --noEmit`.
- **Deployment:** Static build to **GitHub Pages** via GitHub Actions (< 5 MB total) + optional `npm run build:offline` (`vite-plugin-singlefile`) producing a standalone `.html` for air-gapped/proxy-blocked classrooms.

---

## 2. Strict 3-Layer Decoupling & Module Map
Dependencies are strictly acyclic (`ui → worker/renderer/io/i18n`, `worker → core`, `renderer → contracts only`, `core → self only`). Target **≤ 250 lines/file** (hard cap **350 lines**).

| Layer / Folder | Modules | Single Responsibility (Input → Output) |
| :--- | :--- | :--- |
| **`src/core/`** *(Headless, zero DOM/Three)* | `state/arena.ts`, `state/tileMask.ts`, `state/soilProfiles.ts` | Allocate & manage SoA `TypedArray` buffers (`SimStateArena`) and 16×16 active-tile flags. |
| | `swe/hllFlux.ts`, `swe/stepSwe.ts`, `swe/friction.ts` | 2D FVM HLL Riemann flux with Audusse hydrostatic reconstruction, sub-grid barriers, semi-implicit Manning friction, CFL `dt`. |
| | `subsurface/infiltration.ts`, `subsurface/percolation.ts`, `subsurface/lateralFlow.ts`, `subsurface/waterTableInit.ts` | Multi-rate Green-Ampt crust infiltration, vertical Brooks-Corey percolation/exfiltration, 2D Darcy/Dupuit throughflow & baseflow, initial equilibrium. |
| | `vegetation/interception.ts`, `vegetation/evapotranspiration.ts` | Canopy interception (`LAI`, season), root macropore multiplier, root water uptake, Hargreaves/Priestley-Taylor ET. |
| | `hydro/boundaries.ts`, `hydro/gauges.ts`, `hydro/hyetograph.ts`, `hydro/massBalance.ts` | Boundary fluxes, virtual gauging station discharge `Q(t)`, rainfall timeline, `Float64` global mass ledger. |
| | `v2/buildings.ts`, `v2/damage.ts`, `v2/snow.ts` *(v2)* | Building blockage, virtual cellar storage, `h·v` collapse, EU-JRC damage with uncertainty bands, degree-day/RoS snowmelt. |
| | `state/domainMask.ts`, `state/domainTypes.ts` *(25.1)* | Free map shapes: per-cell mask on the rectangle, `+∞` sub-grid walls or a draining ring on the outline, inert outside cells, tile filter — zero SWE-kernel changes, so TS/WASM parity is automatic. |
| | `engine/simEngine.ts`, `engine/computeBackend.ts`, `engine/wasmSweBackend.ts`, `engine/wasm/*` | Orchestrates multi-rate operator splitting via `ComputeBackend`. Session 25: `WasmSweBackend` = the same tiled orchestration as `CpuTsBackend` with the five O(N) SWE kernels (+ wet-tile scan) emitted at runtime as WebAssembly by a ~150-line in-repo encoder (`wasmBinary.ts`, `wasmDsl.ts`; no toolchain, no `.wasm` asset). Bit-identical to TypeScript (proven per preset), default in the Worker with automatic `cpu-ts` fallback. |
| **`src/worker/`** | `simWorker.ts`, `workerClient.ts`, `framePacker.ts` | Runs `SimEngine` off-main-thread; double-buffered `Transferable` frame swap & typed command RPC. |
| **`src/renderer/`** *(Replaceable WebGL2)* | `sceneManager.ts`, `cameraRig.ts` | Three.js WebGL2 context, lighting, orbit/pan controls, Pi-5 quality tiers. |
| | `terrainMesh.ts`, `geologyCurtain.ts` | Smooth height-displaced terrain chunks (Frustum Culling + LOD) + 4-edge live geological stratigraphy cross-section skirt. |
| | `waterSurface.ts`, `shaders/*.glsl.ts` | Depth/turbidity/flow-foam/Fresnel water shader & wet-soil darkening. |
| | `proceduralAssets.ts`, `instancedLayers.ts` | Sharp procedural 3D trees, buildings (intact/damaged/collapsed), floodwalls, and gauge markers via `InstancedMesh` (zero large `.glb` packs). |
| **`src/io/`** | `scenarioCodec.ts`, `geotiffImport.ts`, `openData/*` *(v3)* | Versioned `ScenarioFileV1` JSON encode/decode; v3 CORS fetchers & local GeoTIFF/ASC LiDAR loader. |
| | `openData/catchmentDelineation.ts`, `openData/subCatchments.ts`, `openData/catchmentOutlet.ts` *(25.2)* | **Real catchments**, pure TS on the exact import grid: Priority-Flood+ε fill → D8 steepest descent → Kahn flow accumulation (≈ 0.2 s at 1024²), stream snapping, upstream mask; stream-link sub-catchments for a km² threshold, brush/merge/resample helpers; outlet = D8 exits of the mask (+ valley-floor ring cells near the main exit) → `domain.outletCells` on a `'wall'` edge + `catchment-outlet` gauge. UI: `useOpenDataCatchment`, `CatchmentPad`, `CatchmentOptions` in the online-map preview (Map tab row *Catchment of a stream*). |
| | `openData/scsRunoff.ts`, `openData/upstreamDem.ts`, `openData/riverEntries.ts`, `openData/wallEntries.ts`, `openData/riverInflowPlan.ts`, `openData/riverBoundaries.ts` *(25.3)* | **Inflow for cut rivers:** coarse Terrarium overview (≤ 16 / ≤ 36 tiles, `allowLargeBbox`) delineated like the catchments → rivers crossing the rectangle edge (outside-only accumulation, so meanders are not counted twice), wall entries of catchment parts on the fine grid, main exit; SCS-CN + unit-hydrograph estimate; specs only from existing types (`'inflow'` edge or `wallCells`, downstream `'open'`/`'fixed_stage'`). UI: `useRiverInflow` + `RiverInflowPanel` in the online-map preview (`data-find="riverInflow"` / `"riverOutflow"`). Core: `hydro/boundaryWallInflow.ts`. |
| | `openData/officialCatchments.ts`, `openData/officialCatchmentMask.ts` *(26)* | Official catchment boundaries (USGS NLDI basin / LUBW basis catchments) → mask on the import grid with plausibility checks (see §6). UI: `useOfficialCatchment`, switch + plain status in `CatchmentOptions`, brown comparison lines in `catchmentPadDraw`. |
| **`src/presets/`** | `presetRegistry.ts`, `scenarios/*.ts` | Built-in 1-click A-Level & university presets (including lightweight `256²` Pi-5 benchmark valley). |
| **`src/i18n/`** | `i18n.ts`, `en.ts`, `de.ts` | Strict key-checked EN/DE UI localization (parity verified in unit tests). |
| **`src/ui/`** | `App.tsx`, `panels/*`, `editor/*`, `charts/Hydrograph.tsx` | Toolbar, terrain/river/soil/landuse brush controls, Hyetograph editor, live Storm Hydrograph & Mass Balance HUD. |
| | `DisabledReason.tsx`, `panels/DialogParts.tsx`, `tutorial/{tutorialStepsCatchment,tutorialUiEvents,useModalDialogHost}.ts` *(26)* | **Clarity pass:** every gated button says why it is grey and what to do (visible line + `title` + `aria-describedby`; Map rows show the reason instead of their hint); the online-map dialog is split into numbered steps with an always-visible action bar; tutorial module 6 *Catchment & river inflow* runs hands-on inside the modal dialog — the overlay portals into the open `<dialog>` (top layer) and the dialog reports its stages over a tiny window event bus. |
| | `panels/MapTab.tsx`, `panels/MapActionRow.tsx`, `help/{HelpSheet,helpEntries,useHelpNavigation}`, `useSimShell.ts`, `useCanvasPointer.ts`, `usePresetSwitch.ts` | **Navigation IA (Session 25.1b):** four always-visible tabs *Map · Edit · Weather · Results*; the Map tab is the single home for new / real place / open / save + example landscapes; the Help sheet (`?`) is the only *Where do I find …?* + shortcut overview; every findable control carries a `data-find` (or `data-tutorial-id`) anchor listed in `HELP_ENTRIES`. `App.tsx` only wires hooks. |

---

## 3. Zero-Copy Hot-Path & Worker Transfer Design
- **Inside Worker (`src/core/`):** All physics modules share typed-array views from `SimStateArena` with explicit read/write ownership (documented in `docs/contracts.md`). Zero heap allocations inside `step()`.
- **Worker ↔ Main Thread (GitHub Pages Constraint):** GitHub Pages forbids custom `COOP`/`COEP` HTTP headers, so `SharedArrayBuffer` (and multi-threaded WASM) is unavailable. Installing `coi-serviceworker` is rejected because it breaks cross-origin v3 Open Data requests lacking `CORP` headers.
- **Real-time pacing (Session 24.2, `src/worker/stepLoop.ts` + `paceMeter.ts`):** stepping is decoupled from `requestAnimationFrame` — the Worker runs as many coupled steps as fit into ~16 ms slices (several SWE/subsurface steps per transferred frame), yields via `MessageChannel`, emits frames at 30 Hz (20 Hz when compute-limited) and carries a bounded sim-time backlog (`min(180 s, max(0.5 s, 0.25·speed))`, clamped on speed change). A `PaceMeter` reports the honest achieved speed + Worker busy share; the HUD shows "running at ~N× (target M×)" only when the device is saturated. Profiling (2026-12-04, Snapdragon X): Worker 99 % busy (≈92 % physics, ≈7 % frames) on wet scenes → the CFL-limited CPU step cost, not scheduling, caps the speed; further gains need a faster `ComputeBackend`.
- **Compute backend decision (Session 25, measured):** WebGPU rejected for the SWE step — WGSL has no `f64`, so the mandatory bit-level parity with the Float64-intermediate TypeScript reference (and the `< 1e-6` Kahan-carried mass balance) cannot hold; rain/subsurface run on the CPU every SWE step, forcing a GPU↔CPU round trip per step; and Node-only test gates cannot run it. Scalar WebAssembly reproduces every IEEE-754 op exactly (`+ − × ÷ √ min max`, f32 rounding on store; `cbrt` ported from V8's fdlibm and verified bit-exact) → **4.0–4.3× faster wet SWE step at 256²/512²/1024²**, coupled pi5 valley ×1.6–2.4. WASM SIMD (`f64x2`) was not pursued: only 2 lanes, branch-heavy HLL flux and order-sensitive scatter → small extra gain for much complexity. The SWE fields live in one fixed WebAssembly.Memory via `ArenaFieldAllocator` (zero-copy; JS modules keep their `Float32Array` views). Remaining caps after Session 25 are TypeScript full-grid loops: rain/interception (~32–37 ms per step at 1024²), tile rebuild/planner, subsurface flush (~650 ms per 2 s sim at 1024²) — on a dry 1024² map under rain the browser shows no WASM gain (≈4.6× either way).
- **Solution — Double-Buffered `Transferable` Ping-Pong:**
  - Two pre-allocated compact `RenderFrameBuffers` bounce between Worker and Main Thread via `postMessage(msg, [buf1, buf2, ...])` (~0.05 ms ownership swap, zero clone, zero GC).
  - Transferred fields are strictly render-minimal (`waterDepth`, `flowVelX`, `flowVelY`, `surfaceMoisture`, `edgeCrossSection` RGBA slice; `elevation` + `landuse` sent only when terrain/edit revision increments). Full 10-layer subsurface arrays **never** cross the thread boundary.

---

## 4. Memory Budget (Client Browser + Pi 5 Targets)
**Session 25.1:** fixed size caps were replaced by a per-device estimate (`src/presets/deviceBudget.ts`, shown by `BudgetHints` in the new-map wizard and the online-map preview): memory from `estimateArenaByteLength` + ~140 B/cell render/transfer buffers + 60 MB app vs. 25 % of `navigator.deviceMemory`; speed ≈ 45× · (65 536 / effective cells)^0.8 · cell-size and CPU-class factors, where effective cells = 0.6 · rectangle + 0.4 · map cells (rain/soil loops still visit the whole rectangle). Honest EN/DE warnings, a suggested cell/grid size, and always an override. The table below remains the reference for the arena itself.

Assumes 6 default subsurface layers (and 10-layer max ceiling) storing `thickness, porosity, ks, theta` (`Float32`) + `materialId` (`Uint8`) = `17 B/cell/layer`:

| Grid Preset | Cells | SWE + Terrain + Barriers + Veg (~56 B/cell) | Subsurface 6 Layers | Subsurface 10 Layers | Render Buffers + WebGL2 Textures | Total Est. (6L / 10L) | Target Hardware |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| **`256²` (Pi 5 / School)** | 65,536 | 3.7 MB | 6.7 MB | 11.1 MB | ~14 MB | **~25 / 29 MB** | Raspberry Pi 5, Chromebooks |
| **`512²` (Standard)** | 262,144 | 14.7 MB | 26.7 MB | 44.6 MB | ~38 MB | **~80 / 98 MB** | Standard Laptops / Desktops |
| **`1024²` (High-Detail)** | 1,048,576 | 58.7 MB | 107.0 MB | 178.3 MB | ~120 MB | **~286 / 357 MB** | High-RAM Desktops *(UI warns if >6 layers)* |

---

## 5. Rendering Decoupling, Visual Quality & Human-Crafted UX
- **Strict Rule:** Frustum culling, chunked terrain LOD, and instanced tree LOD affect **GPU draw calls only** — physics always executes at the map's exact uniform resolution (`1 m`, `2 m`, `4 m`).
- **Smooth Mesh:** Terrain renders as a continuous vertex-displaced grid with analytical normals, detail micro-noise, slope-dependent rock/soil splatting, and live surface-moisture darkening (no stepped voxel blocks).
- **Geological Edge Curtain:** Four vertical border skirts sample the exact boundary cells' layer thicknesses, material colors, and volumetric moisture `theta / phi` so students see infiltration fronts and rising water tables live in 3D.
- **Human-Crafted UI/UX Design Standard:**
  - **Visual Identity:** Aim for calm, tactile scientific-instrument / Swiss-cartography aesthetics (warm light or refined neutral surfaces, crisp hairline borders, clear typographic scale, restrained color accents used strictly for meaning — water, rain, flood warnings). **Avoid** generic dark-slate neon-cyan glassmorphism, stacked pill badges, glowing borders, and cluttered multi-card HUD overlays covering the 3D scene.
  - **Self-Explanatory First-10-Seconds Experience:** On first load, the 3D landscape dominates the viewport (≥ 80 % unobstructed). Primary controls are immediately obvious: **Choose Scenario → Play/Pause & Time Speed → Explore or Edit**. Every tool and button uses plain everyday language (EN/DE) with concise inline hints or tooltips — zero unexplained abbreviations (`dt`, `SWE`, `Se`, `dz`, `ET`, `Pi 5 ready` badges) in the main view.
  - **Progressive Disclosure:** Keep developer/validation telemetry (`dt (SWE)`, `Worker Step`, `Rel. Error`, detailed mass-balance breakdown) tucked inside an optional collapsible **"Diagnostics / Details"** drawer rather than permanently plastered over the canvas. Group editor tools cleanly by intent with clear visual icons/previews and guided step prompts (e.g., placing a gauge or levee).
  - **Natural, Grounded 3D Presentation:** Cohesive natural daylight palette, legible water-depth color progression, clear scale/legend cues, and clean geometry transitions without floating artifacts or LOD seam cracks.

---

## 6. v3 Zero-Backend Open Data & CORS Strategy
| Source | Data | Browser CORS (GitHub Pages) | Strategy in v3 |
| :--- | :--- | :--- | :--- |
| **AWS Terrarium / Copernicus GLO-30 COG** | Global DEM (~30 m) | **Yes** — Terrarium `*`; GLO-30 via the OpenTopography S3 mirror (`opentopography.s3.sdsc.edu/raster/COP30/COP30_hh/`, echoes any origin, live-verified 2026-12-04). The official AWS bucket `copernicus-dem-30m` sends **no** CORS header. | Terrarium = default online DEM; GLO-30 = optional 30 m source (best-effort community mirror, typed network error if it ever changes) + OSM waterway stream-burning. |
| **Local GeoTIFF / ESRI `.asc`** | 1 m LiDAR (DEFRA, DGM1, USGS) | **100% Offline** | Client-side drag-&-drop parser (`geotiff`) — solves both 30 m coarseness & UK DEFRA CORS gaps. |
| **OSM Overpass API** | Rivers, buildings, landuse, levees | **Yes** *(rate-limited)* | Small-bbox queries (`≤ 4 km²`), mirror fallback + exponential backoff. |
| **Open-Meteo API** | Historical/forecast rain & temp | **Yes (`*`)** | Direct JSON import into Storm Hyetograph & temperature profile. |
| **ISRIC SoilGrids** | Soil texture (250 m) | **Unreliable / 503** (CORS worked live on 2026-12-03) | Optional single best-effort point query (no retry loop); typed fallback to 5 editable regional soil profiles; per-layer manual override in the staging dialog; source recorded in `provenance.layerSources.soil`. |

**Official catchment boundaries (Session 26, live-verified from the Pages origin on 2026-12-05):** the *Official boundaries* switch is real in two regions and greyed with an honest hint elsewhere (region = centre of the downloaded box; `officialRegionFor`).
- **USA — USGS NLDI** (`api.water.usgs.gov/nldi/linked-data`): `comid/position?coords=POINT(lon lat)` → NHDPlus segment, `comid/{id}/basin?simplified=false&splitCatchment=false` → one upstream polygon (`splitCatchment=true` answers 400 for `comid`). The basin ends at the segment's downstream end (can reach a little below the click). Accepted only within 0.25–4× of the computed catchment: a tributary missing from NHDPlus gets the basin of the next larger river (live: 44 km² for a 2.2 km² stream) — then the computed boundary stays and the official one is drawn as a brown comparison line.
- **Baden-Württemberg — LUBW** `GDI/INSPIRE_Gewaessernetz/MapServer` layer 7 *DrainageBasin* (9,376 AWGN basis catchments, ~2–15 km²). Its `query` and WFS return **no geometry**, but `identify` with an envelope does (≈ 90 polygons / 150 kB / 0.1 s for a 7 km box, WGS84). The basins carry no upstream links, so the terrain-computed catchment selects every part that lies ≥ 50 % inside it; accepted only if the union still holds the clicked outlet (± 2 cells) and covers ≥ 50 % of the computed area. On small maps (e.g. the 2.8 km Elztal example) the parts are as large as the map or are strips along the main river → computed boundary kept, honest text. The official divides are always drawn as brown lines on the preview for comparison. **Not used:** `wfs/Gewaessereinzugsgebiet_AWGN` (only 29 aggregated areas of up to ~40,000 km²).
- Code: `src/io/openData/officialCatchments.ts` (fetch/parse, typed `OfficialCatchmentError`), `officialCatchmentMask.ts` (even-odd raster of rings on the import grid with the OSM/shape projection, part labels, snapping, plausibility), UI `useOfficialCatchment.ts` → `useOpenDataCatchment` (computed mask first, official mask swapped in when it arrives; newer clicks win). Still no CORS-capable source for the rest of Europe (EEA WISE, Bavaria, NRW = no CORS, see 25.4).

Every imported layer (elevation, soil profile, roughness, buildings, rainfall) enters the standard editable `ScenarioFileV1` pipeline and can be manually overwritten via editor brushes.
