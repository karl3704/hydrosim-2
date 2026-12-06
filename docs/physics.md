# Physics & Hydrology Specification

All internal calculations strictly use **SI units** (`m`, `s`, `m/s`, `m³/s`, `kg`, `°C`).
Grid indexing: uniform Cartesian cells of size `dx` (configurable per map: `1 m`, `2 m`, `4 m`; fixed during simulation), flattened row-major `idx = iy * nx + ix`.

---

## 1. Active-Tile Optimization (Uniform Grid, No AMR)
- Grid is partitioned into `16 × 16` cell tiles (`activeTiles: Uint8Array`).
- A tile is active if any cell in the tile or its 1-cell halo has `h > h_eps`, active rainfall/inflow, or subsurface exfiltration.
- Skipped tiles have zero surface flux by construction → **bit-for-bit identical** to full-domain sweeps with 3–10× speedup on valley/river floods and zero AMR hanging-node conservation errors.

---

## 2. Surface Flow: Full 2D Shallow Water Equations (FVM / HLL)
Conservative variables per cell: depth `h [m]`, unit discharges `qx = h·u`, `qy = h·v [m²/s]`. Bed elevation `z [m]`, water surface elevation `η = z + h`. Dry threshold `h_eps = 1e-4 m`.

### 2.1 Well-Balanced Audusse Hydrostatic Reconstruction + Sub-Grid Barriers
At every interior cell face separating left cell `L` and right cell `R` (normal direction `x` or `y`), with optional thin sub-grid barrier crest height `z_b >= -∞` stored on face arrays (`barrierX`, `barrierY`):
1. **Effective face bed elevation:** `z_f = max(z_L, z_R, z_b)`
   *(Handles arbitrary steep slopes AND thin floodwalls/levees thinner than `dx` with zero grid smearing and automatic overtopping when `η > z_b`!)*
2. **Reconstructed positive depths:** `h*_L = max(0, h_L + z_L - z_f)`, `h*_R = max(0, h_R + z_R - z_f)`.
3. **Desingularized velocities (Kurganov-Petrova):**
   `u = (√2 · h · qx) / √(h⁴ + max(h⁴, h_eps⁴))` *(prevents blow-up as `h → 0`)*.
4. **HLL Riemann Flux `F_f`:** Using wave speeds `s_L = min(u_L - √(g·h*_L), u_R - √(g·h*_R))` and `s_R = max(u_L + √(g·h*_L), u_R + √(g·h*_R))`.
5. **Well-balanced bed source term:** Adds hydrostatic pressure difference `0.5·g·(h*_L² - h_L²)` to `L` and `0.5·g·(h_R² - h*_R²)` to `R` → guarantees **exact Lake-at-Rest (C-property)** on arbitrary slopes to floating-point precision.
6. **Conservative Update:** Every face flux subtracted from `L` is added identically to `R` → exact surface mass conservation.

### 2.2 Semi-Implicit Manning Friction & CFL Time Step
- **Friction (post-advection, per wet cell):**
  `n = Manning's n(landuse, vegetation)`
  `denom = 1 + dt · g · n² · |q*| / max(h, h_eps)^(7/3)`
  `qx_new = qx* / denom`, `qy_new = qy* / denom` *(unconditionally stable, never reverses flow)*.
- **Adaptive CFL:**
  `dt_swe = CFL · dx / max_active(max(|u| + √(g·h), |v| + √(g·h), 1e-3))`, with `CFL = 0.45`, clamped to `[dt_min, dt_max]`.
- **Depression & Bankfull Behavior:** Emerges organically from continuous DEM topography `z` without artificial channel/floodplain thresholds.

---

## 3. Multi-Rate Subsurface Column (5–10 Configurable Layers)
Runs via **operator splitting** at coarse step `dt_sub` (`1–5 s` accumulated from SWE steps); slow baseflow & ET update at `dt_slow` (`10–60 s`). Every exchange between surface and layer `0` updates `h` and the global mass ledger identically.

### 3.1 Per-Cell, Per-Layer State (`k = 0 .. nLayers - 1`)
Default 6 layers (configurable `5..10`): e.g. `0: Surface Crust (0.03 m)`, `1: Topsoil (0.12 m)`, `2: Upper Rootzone (0.35 m)`, `3: Lower Rootzone (0.50 m)`, `4: Subsoil (1.0 m)`, `5: Regolith/Aquifer (2.0 m)` down to impermeable bedrock.
Each `(cell, layer)` stores its own editable `thickness dz [m]`, `materialId [u8]`, `porosity φ [-]`, `Ks [m/s]`, and volumetric moisture `θ [-]` (`0 <= θ <= φ`).

### 3.2 Infiltration, Percolation, Throughflow & Baseflow
1. **Hortonian Infiltration-Excess (`surface → layer 0`):**
   - Effective topsoil conductivity: `K_eff = Ks_0 · f_root(rootAge) · f_crust(θ_0)`.
   - Dry-crust hydrophobicity: when `θ_0 < θ_crust` (baked/compacted soil), `f_crust ∈ [0.15, 1.0]` throttles entry → authentic flash overland runoff on bone-dry ground.
   - Modified Green-Ampt capacity: `f_cap = K_eff · (1 + (ψ_f + h) · (φ_0 - θ_0) / max(F_cum, F_min))`.
   - Actual infiltration `I = min(h, f_cap · dt_sub, (φ_0 - θ_0) · dz_0)`.
2. **Vertical Percolation & Dunne Saturation-Excess (`k → k+1`, upward exfiltration):**
   - Effective saturation `S_e = clamp((θ_k - θ_r) / (φ_k - θ_r), 0, 1)`.
   - Brooks-Corey unsaturated conductivity: `K(θ_k) = Ks_k · S_e^(2b + 3)`.
   - Downward drainage `D_k = min(K(θ_k) · dt_sub, (θ_k - θ_fc) · dz_k, (φ_{k+1} - θ_{k+1}) · dz_{k+1})`.
   - Upward saturation / exfiltration: if lateral inflow overfills layer `k` above `φ_k`, excess pushes upward to `k-1`; excess above `layer 0` exfiltrates directly into surface water `h` (**Dunne saturation-excess & spring seepage**).
3. **2D Lateral Throughflow & Baseflow:**
   - For saturated/perched layers (where `θ_k > θ_fc`), hydraulic head `H_k = z_bottom_k + h_sat_k`.
   - Face Darcy/Dupuit flux `q_lat = -Ks_h_face · h_sat_face · (H_R - H_L) / dx`, clamped to available drainable water → feeds incised river channels during storm recession (throughflow) and dry intervals (baseflow).
   - *Implementation note (Session 27.1):* the explicit lateral substeps run in WebAssembly when the soil fields live in its memory — a line-by-line port that reproduces the TypeScript loops bit for bit (same face order, operation order and Float64 sums). Percolation stays TypeScript: its Brooks-Corey `S_e^(2b+3)` needs V8's correctly rounded `Math.pow`, and a gather/`pow`/finish split gained only 1–3 % on the coupled step (measured), so it was not kept.
4. **Initial Water-Table Equilibrium (`waterTableInit`):**
   - Optional pre-sim initialization sets `z_wt` smoothly below topography, intersecting carved river beds so streams start in realistic baseflow equilibrium instead of vanishing into dry soil.

---

## 4. Vegetation, Interception & Evapotranspiration
- **Interception Storage:** `S_max = k_int · LAI(vegType, season)`. Rainfall fills `S_int` first; overflow drops to surface as throughfall. Canopy water evaporates at potential rate `ET_0` between storms.
- **Root Effects:** Mature roots multiply topsoil `Ks_0` via macropores (`f_root` up to `4×`), add hydraulic roughness `n`, and extract transpiration from rootzone layers (`k = 1..3`) scaled by moisture stress `β(θ)`.
- **Evapotranspiration (Multi-Day Antecedent Moisture):** Hargreaves/Priestley-Taylor `ET_0(T, season)` dries canopy + rootzone during dry intervals (supporting up to `3600×` dry fast-forward between multi-day storms).

---

## 5. Boundary Conditions & Virtual Gauging Stations
- **Boundary Segments (N/S/E/W or edge masks):**
  - `OPEN_TRANSMISSIVE` (`'open'`): zero-gradient outflow (`h_ghost = h_in`, `q_ghost = max(0, q_in)`, `z_ghost = z_in`), preserves Lake-at-Rest for still water, exact flux integrated into `cumOutflow`.
  - `FREE_OUTFALL` (`'free_outfall'`): dry-ghost critical-depth overfall (`h_ghost = 0`, `q_ghost = 0`) for steep chutes and free-draining catchment outlets, exact flux integrated into `cumOutflow`.
  - `CLOSED_WALL` (`'wall'`): reflective zero-flux boundary.
  - `INFLOW_HYDROGRAPH` (`'inflow'`): prescribed discharge `Q(t)` distributed across wet channel cells at boundary, tracked in `cumInflow`.
  - `FIXED_STAGE` (`'fixed_stage'`): prescribed water level `η_bc(t)` (coastal/tidal/lake boundary), net exchange tracked in `cumInflow`/`cumOutflow`.
  - **Inflow through the map wall (Session 25.3, `src/core/hydro/boundaryWallInflow.ts`):** an `'inflow'` spec may list `wallCells` (≤ 64 map cells whose `side` face is a map-shape wall to an outside cell) instead of a rectangle range — used when a catchment part is simulated without its upstream parts. `Q(t)` is split exactly like the edge inflow (by depth when wet, else over the cells ≤ 5 cm above the lowest), added as face mass flux `q` plus advective momentum `q²/h_bc` (`h_bc = max(h, (q²/g)^{1/3})`) into the map; the wall pressure stays in the interior kernel; booked as `cumInflow` only for cells of visited tiles. No kernel change → TypeScript/WebAssembly bit-identical (tested).
- **Upstream inflow estimate for cut rivers (Session 25.3, `src/io/openData/scsRunoff.ts`, classroom-grade, labelled ±30–50 %):** SCS curve number (TR-55 AMC II table for soil group A–D × cover, AMC I/III conversion), `S = 25400/CN − 254 mm`, `Ia = 0.2 S`, `Q = (P − Ia)² / (P + 0.8 S)` on the storm that is loaded with the map; SCS dimensionless curvilinear unit hydrograph (NEH-630 Table 16-1) with `T_p = Δt/2 + t_lag`, `t_lag = 0.6 T_c`, Kirpich `T_c` from Hack's-law stream length `L = 1.4 A^0.6` and mean slope `relief / L`; ordinates normalised so the routed volume equals runoff depth × area exactly; plus baseflow `0.01 m³/s/km²`. Upstream area/relief come from the fine import grid (catchment-part walls) and a coarse Terrarium overview (12 km or 35 km around the map) for rivers crossing the rectangle edge. Areas > 500 km² or reaching the overview edge get no automatic value (the user enters a discharge; a manual peak scales the estimated shape or gives a steady flow). Downstream exit: `'open'`, `'fixed_stage'` constant (`bed + depth`) or a Manning normal-depth rating `η(t) = z_bed + (Q n / (B √S))^{3/5}` (`n = 0.035`, `B = 4√Q_peak`) of the expected outflow (inflows + the map's own SCS runoff).
- **Map domain mask (free map shapes, Session 25.1, `src/core/state/domainMask.ts`):** a per-cell 0/1 mask on the rectangular grid. Outside cells are inert (`h = q = 0`, canopy/snow 0, every soil layer `θ = 0`, `Ks = 0` → no rain, no storage, no lateral/vertical flow) and their 16×16 tiles are never visited unless they hold map or ring cells (provably dry → bit-identical skip). The outline is either
  - `'wall'`: faces between inside and outside cells get a sub-grid barrier crest `+∞` → the unchanged Audusse/HLL kernel returns zero mass flux plus the hydrostatic wall pressure `½ g h²` (Lake-at-Rest preserved), or
  - `'outfall'`: outside cells 4-adjacent to the map ("ring") act like a `free_outfall` ghost along the outline — after each SWE step their water (exact Kahan volume `h + carry`) is removed and booked as `cumOutflow`. The real outside terrain stays in `z`, so water leaves only where the land falls away (Audusse `z_face = max(z_L, z_R)`). Soil water never crosses the outline.
  Rectangle boundary segments on outside edge cells compile to inert walls (inflow is redistributed over the inside cells of its segment). An all-inside mask installs nothing → physics bit-identical to an unmasked map; with a mask the TypeScript and WebAssembly backends stay bit-identical (no kernel changes).
- **Virtual Gauging Stations:** User/preset transect of grid faces computing exact instantaneous discharge `Q_gauge(t) = Σ (F_h_face · dx) [m³/s]` for the live **Storm Hydrograph** (Lag Time, Peak Discharge, Rising/Falling Limb).

---

## 6. v2 Extensions (Pre-Hooked in v1 State)
- **Shared Face & Elevation Composition (`src/core/v2/faceComposer.ts`):** Maintains immutable pre-v2 terrain baselines (`barrierX/Y`, `z`) so buildings, flood defences, collapse cellar pits, and editor brushes never overwrite one another. Effective face crest is deterministically `max(baseBarrier, activeDefences, intactBuildingWalls / collapsedRubble)`.
- **Buildings & Collapse Pit:** Footprint registers perimeter barriers and routes rainfall on intact roofs conservatively to non-building exterior gutter cells. Optional virtual cellar (`cellarCap`, `cellarVol`) fills via Torricelli orifice seepage when adjacent `h > sillHeight`. Collapse triggers if `max(h·v, c_v·h·v²) > resilienceThreshold` → recomposes perimeter barriers to rubble/defences, **excavates the cellar footprint into an open pit** (`z_new = z_base - cellarDepthM`), and releases `cellarVol` conservatively into the pit so water sits at or below exterior water-surface elevation without creating an artificial dam-break column. Mid-run additions and removals are transactional and incremental, preserving existing building states and cellars.
- **EU-JRC Depth-Damage Curves & Honest ROI:** Maps peak **depth above floor elevation** (`max(0, z + h - floorElevationM)` for buildings; `h` for non-building landuse) with velocity (`> 0.5 m/s`) and multi-day duration modifiers to EU-JRC (Huizinga et al., 2017) damage functions. A **10 cm flood-hazard threshold** (`FLOOD_HAZARD_THRESHOLD_M = 0.10 m`) gates flooded area (`> 10 cm`), affected building counts, landuse damage, and duration accumulation so millimeter rainfall films are not misreported as floods. Monetary and ratio outputs ALWAYS return an ordered **uncertainty interval `[low, median, high]`** (`0 < low < median < high` whenever `median > 0`, including saturation and collapse where `damageRatio = damageEur / baseAssetValueEur` reflects the +12% demolition surcharge and rebuild uncertainty). Cost–benefit comparison (ROI/BCR) requires time- and scenario-matched baselines, uses incremental 30-year NPV costs of newly added defences, and supports selectable return periods (`HQ10` / `HQ30` / `HQ100`, `PV(Benefit) = avoidedDamage · annuityFactor / T`) as well as an explicit non-annualized `'single_event'` comparison mode without a 30-year viability verdict.
- **Urban Drainage (Session 28.1, `src/core/hydro/urbanDrainage.ts`):** classroom-grade sewer / street-inlet sink. Every sealed town cell (land cover `URBAN`) and every building roof inside the map is connected; each SWE step the sewer takes `min(h, C · dt)` from such a cell (`C` = capacity in mm/h, default 25 mm/h for imported towns, editable 0–60 mm/h in the Results tab, stored as `v2Data.drainage.capacityMmPerHr`; absent = no sewer → older scenarios unchanged). It runs before the building step, so roof water goes to the sewer and only the part above `C` overflows to the gutter cells (and possibly into the cellar). Removal is Kahan-exact with the depth carry; the water leaves the map and is booked as its own ledger term `V_sewer`. Rain heavier than `C` ponds again. Damage rules: water in a cellar counts only from 10 cm standing water (`CELLAR_DAMAGE_THRESHOLD_M`), and the depth above a building's floor seen from a wall cell is `min(h, max(0, z + h − z_floor))` — on slopes the uphill neighbour lies above the mean-footprint floor, and water inside cannot stand deeper than outside (`src/core/v2/buildingHazard.ts`).
- **Snowpack & Rain-on-Snow:** Elevation temperature lapse `T(z) = T_ref - 0.0065·(z - z_ref)` relative to a per-scenario valley reference elevation (`snowRefElevationM`, also applied to basin-mean ET temperature). Precipitation at/below `T_snow` accumulates in `snowSwe [m]`; above `T_0` (`dT = max(0, T - T_0)`), potential melt combines dry degree-day melt, sensible rainwater heat (`k_ros = c_w / L_f`), and a smooth rain-intensity-gated turbulent/condensation Rain-on-Snow exchange term (`M = DDF·dT·dt + k_ros·P_rain·dT + DDF_turb · [I / (I + 5 mm/h)] · dT · dt`), entering surface `h` conservatively via Kahan carry. *(Classroom simplification: liquid-water retention/refreezing inside the snowpack and elevation-dependent snowline initialization are omitted; `snowInitMm` initializes uniform SWE across cells.)*

---

## 7. Global Mass Conservation Law (Hard Invariant)
Tracked in **`Float64`** (`MassBalanceLedger`):
$$\text{Storage}(t) = \sum_{\text{cells}} dx^2 \left( h + \sum_k \theta_k dz_k + S_{\text{int}} + h_{\text{snow}} \right) + \sum_{\text{bldg}} V_{\text{cellar}}$$
$$\text{Error}(t) = \big(\text{Storage}(t) - \text{Storage}(0)\big) - \big(V_{\text{rain}} + V_{\text{inflow}} - V_{\text{outflow}} - V_{\text{ET}} - V_{\text{sewer}}\big)$$
**Acceptance Gate:** `|Error(t)| / max(Storage(0) + V_rain + V_inflow, 1e-3) < 1e-6` across all benchmark runs.
