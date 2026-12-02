# HydroSim

**Open-source 2.5D/3D browser-based hydrology & flood simulator** built for geography classrooms, A-Level / university hydrology teaching, and flood-risk exploration — running 100% client-side with zero backend (GitHub Pages + standalone offline HTML, MIT license).

---

## Key Features (v1)

### Physically Grounded Hydrology & Hydraulics (`src/core/`)
- **Full 2D Shallow Water Equations (SWE):** Finite-Volume HLL Riemann solver with Audusse hydrostatic reconstruction (Lake-at-Rest C-property), Kurganov-Petrova velocity desingularization, sub-grid cell-edge barriers (floodwalls & earth levees), unconditionally stable semi-implicit Manning friction, adaptive CFL timestepping, and 16×16 Active-Tile-Skipping.
- **5–10 Layer Hybrid Subsurface Hydrology:** Modified Green-Ampt infiltration with dry-crust hydrophobicity and root macropore scaling (Hortonian infiltration-excess), vertical Brooks-Corey unsaturated percolation with perched water tables and Dunne saturation-excess exfiltration, 2D lateral Darcy/Dupuit throughflow & incised-channel baseflow, plus initial phreatic water-table equilibrium initialization.
- **Vegetation, Phenology & Multi-Day ET:** Seasonal LAI canopy interception (`spring`, `summer`, `autumn`, `winter`), Hargreaves-Samani / Priestley-Taylor potential evapotranspiration, Feddes moisture-stress root uptake, and Green-Ampt crust recovery across multi-day dry intervals.
- **Strict Global Mass Conservation:** `Float64` 4-reservoir `MassBalanceLedger` (surface + subsurface + canopy + boundary/rain/ET fluxes) with Kahan depth-carry compensation maintaining relative mass error `< 1e-6`.
- **Configurable Boundaries & Virtual Gauges:** `wall`, `open` (zero-gradient), `free_outfall`, `inflow` Q(t), and `fixed_stage` boundary conditions; divergence-theorem virtual gauging station transects reporting live `Q(t)` and max depth.

### Interactive 3D WebGL2 Visualization (`src/renderer/`)
- **Chunked Heightfield Terrain & Frustum-Culled LOD:** Smooth vertex-displaced terrain (never alters physics resolution), slope/landuse splatting, and live surface-moisture darkening.
- **Live 4-Edge Geological Stratigraphy Curtain:** Real-time cross-section skirts on all 4 domain edges visualizing soil layers, infiltration fronts, and rising phreatic water tables in 3D.
- **Custom 3D Water Surface Shader:** Beer-Lambert depth absorption, velocity-based turbidity, flow-advected foam & ripples, Schlick Fresnel reflections, and bank-clamped water surface rendering.
- **Sharp Procedural 3D Assets:** `InstancedMesh` deciduous/coniferous/shrub trees scaled by stand age & season, floodwalls/levees, and virtual gauging station markers (zero heavy `.glb` packs).

### No-Code 3D Editor, Storm Designer & Live Hydrograph (`src/ui/`)
- **Interactive 3D Canvas Brushes:** Raise/Lower (Alt-invert), Smooth, Carve River, Paint 5–10 Layer USDA Soil Columns, Paint Landuse/Forest + Stand Age, Place Inflow/Edge BCs, 2-Click Virtual Gauge Placement, and Draw Floodwalls/Levees.
- **Single- & Multi-Day Storm Hyetograph Designer:** Interactive segment editor (`min`/`h`) with presets (`Cloudburst`, `Frontal Rain`, `3-Day Double Storm`, `Dry Recession`) and `1×`–`3600×` simulation speed.
- **Live Storm Hydrograph:** Dual-axis rainfall (`mm/h`) vs. virtual gauge discharge `Q(t)` (`m³/s`) chart with Peak Discharge, Lag Time, Rising/Falling Limb shading & phase badges, multi-gauge comparison, interactive hover scrubbing, and peak-preserving adaptive downsampling for bounded memory on multi-day runs.
- **Bilingual EN/DE UI & Portable Scenarios:** 100% key-checked English/German UI (`src/i18n/`), 4 built-in `256²` procedural presets (Pi 5 ready), and lossless `ScenarioFileV1` JSON Export/Import.

---

## Quick Start

Requires **Node.js >= 20.19** (cross-platform: Windows 11 ARM64/x64, macOS, Linux / Raspberry Pi 5 ARM64).

```bash
npm install
npm run dev            # Start local Vite dev server
npm run build          # Production build for GitHub Pages (dist/)
npm run build:offline  # Standalone single-file HTML build (dist-offline/index.html)
```

### Offline Classroom Mode (Single HTML File)
Run `npm run build:offline` to generate a single self-contained `dist-offline/index.html` (~1 MB, including the inlined Web Worker as a Blob URL and all procedural 3D assets). It can be copied to a USB stick or opened directly from `file://` in air-gapped or proxy-restricted classrooms with zero network requests.

---

## Verification & Automated Test Gates

All verification gates run **100% headlessly in Node.js** (zero browser/Playwright requirement):

```bash
npm run typecheck         # TypeScript strict mode (tsc --noEmit)
npm run lint              # ESLint + file-size cap (<= 350 lines) & import hygiene
npm run check:boundaries  # AST verification: zero DOM/Three/UI in src/core & zero cycles
npm run test:unit         # Vitest unit, codec, worker ping-pong, editor & hydrograph tests
npm run test:physics      # UK EA hydraulic benchmarks (Tests 1, 2, 4, 6A, C-Property) & hydro benchmarks
npm run build             # Production bundle verification
npm run build:offline     # Single-file offline HTML build verification
```

---

## Architecture & Hardware Targets

- **Strict 3-Layer Decoupling:** `src/core/` (pure headless TypeScript numerics) → `src/worker/` (Double-Buffered `Transferable` ping-pong, no `SharedArrayBuffer` required for GitHub Pages) → `src/renderer/` (replaceable Three.js WebGL2) & `src/ui/` (React 19).
- **Hardware Presets:**
  - `256²` (`pi5` default): ~25–29 MB RAM — smooth interactive performance on Raspberry Pi 5 & Chromebooks.
  - `512²` (`balanced`): ~80–98 MB RAM — standard laptops & desktops.
  - `1024²` (`high`): ~286–357 MB RAM — high-RAM desktops (automatic UI warning above 6 soil layers).

Detailed engineering documentation lives in [`docs/`](docs/):
- [Architecture & Memory Budgets](docs/architecture.md)
- [Physics & Numerical Formulation](docs/physics.md)
- [Typed Interfaces & Contracts](docs/contracts.md)
- [Validation & UK EA Benchmarks](docs/validation.md)

---

## Roadmap

- **v1 (Complete):** Headless 2D SWE + 5–10 layer subsurface + vegetation/ET core, WebGL2 3D terrain/curtain/water/procedural assets, no-code 3D editor, Storm Hyetograph designer, live Storm Hydrograph, EN/DE localization, `ScenarioFileV1` JSON, GitHub Pages CI & single-file offline HTML.
- **v2 (Planned):** Structural building blockage, virtual cellar storage, `h·v` collapse mechanics, EU-JRC depth-damage curves with explicit `[low, median, high]` uncertainty bands, and degree-day / Rain-on-Snow melt.
- **v3 (Planned):** Zero-backend real-world Open Data imports (AWS Terrarium / Copernicus COG DEM, client-side offline GeoTIFF/`.asc` 1 m LiDAR drag-and-drop, OSM Overpass, Open-Meteo).

---

## License

Released under the [MIT License](LICENSE).
