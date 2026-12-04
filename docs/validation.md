# Validation & Automated Test-Gate Specification

All gates run **100% headlessly in Node.js** (Vitest + TypeScript + ESLint) with zero browser/Playwright dependency, ensuring identical verification on Windows 11 ARM64, Raspberry Pi 5 Linux ARM64, and GitHub Actions CI.

---

## 1. Gate 1 — Static & Architectural Hygiene
1. `npm run typecheck`: `tsc --noEmit` with `strict: true`, `noUncheckedIndexedAccess: true`.
2. `npm run lint`: ESLint clean (0 errors) + max file length **≤ 350 lines** (warn at 250).
3. `npm run check:boundaries`: Automated import graph check verifying:
   - `src/core/**` imports **zero** browser/DOM globals, `three`, `react`, `src/renderer`, `src/ui`, or `src/worker`.
   - `src/renderer/**` imports **zero** `src/core/**` physics kernels (types/contracts only) and zero `src/ui/**`.
   - Zero circular module dependencies across `src/**`.

---

## 2. Gate 2 — Core Unit & Numerical Invariants (`npm run test:unit`)
- **Positivity & NaN Guard:** `h >= 0`, `0 <= theta <= porosity`, finite velocities across extreme inputs (`h = 0`, `h = 1e-5`, sudden rain spikes).
- **Lake-at-Rest (C-Property):** Steep irregular DEM with emergent island & submerged ridge, initial quiescent `η = const` for 500 steps → `max(|Δh|) < 1e-6 m`, `max(|u|, |v|) < 1e-6 m/s`.
- **Active-Tile Bit-Exactness:** Valley flood with 16×16 active-tile skipping matches full-domain sweep within `< 1e-6 m`.
- **Sub-Grid Barrier Seal & Overtopping:** Barrier at `z_b` transmits **0.0 m³** when `η <= z_b`; overtops smoothly with exact mass conservation when `η > z_b`.
- **Data & i18n Integrity:** `ScenarioFileV1` serialize/deserialize roundtrip; strict 1:1 key parity between `src/i18n/en.ts` and `src/i18n/de.ts`; Double-Buffered Transferable ownership cycle test.

---

## 3. Gate 3 — UK Environment Agency (EA) 2D Hydraulic Benchmarks (`npm run test:physics`)
Headless Node adaptations of recognized **UK Environment Agency (2013) 2D Hydraulic Modelling Benchmarks**:

| Benchmark | Scenario | Pass Criteria |
| :--- | :--- | :--- |
| **EA Test 1 — Disconnected Water Body** | Inflow fills basin 1, overtops ridge into disconnected basin 2, settles to rest. | Basin 2 final depth within ±2% of analytical/EA equilibrium; zero spurious oscillations; mass error `< 1e-6`. |
| **EA Test 2 — Floodplain Depressions** | Multi-depression topography with sequential sill spillovers & depression storage. | All connected depressions fill in exact elevation order; residual ponding conserved; mass error `< 1e-6`. |
| **EA Test 4 — Flood Propagation Speed** | Point inflow onto flat rough plane (`n = 0.05`, open BCs). | Wave-front arrival matches analytical celerity envelope; **360° radial isotropy** (diagonal vs. axial radius spread `< 5%`). |
| **EA Test 6A / Ritter 1D-2D Dam Break** | Instantaneous barrier removal (`h_L > 0`, `h_R = 0` & wet-bed `h_R > 0`, `Fr > 1`). | L1 water-depth error `< 5%` vs. Ritter/Stoker analytical solution; shock remains oscillation-free. |
| **Steep-Slope Wetting & Drying** | 20% inclined channel pulsed with storm, draining fully to dry bed. | No velocity spikes (`Fr` bounded), smooth drying back to `h < h_eps`, mass error `< 1e-6`. |

---

## 4. Gate 4 — Hydrological & v2 Process Benchmarks (`npm run test:physics`)
- **Hortonian Infiltration-Excess:** Bone-dry crusted topsoil (`theta_0 < theta_crust`) under intense storm generates immediate surface runoff (`I > f_cap`) while deep layers stay unsaturated.
- **Dunne Saturation-Excess:** Pre-saturated valley bottom exfiltrates and generates overland flow under mild rainfall even when `K_s` exceeds rainfall rate.
- **Throughflow & Baseflow Recession:** After storm ends, incised channel maintains positive falling-limb discharge fed by lateral Darcy/Dupuit drainage.
- **Forest vs. Urban Hydrograph Response:** Identical catchment & storm; mature forest yields strictly **longer Lag Time**, **lower Peak Discharge**, and higher cumulative Interception + Infiltration than urbanized cover.
- **Multi-Day Antecedent Moisture & ET:** 3-day dry ET interval lowers rootzone `theta` and measurably reduces Storm #2 peak discharge vs. no-ET control.
- **v2 Building Collapse & Uncertainty (added in v2):**
  - Exceeding `h·v` collapse threshold drops building barrier & releases `cellarVol` with mass error `< 1e-6`.
  - EU-JRC damage engine strictly emits `0 <= low < median < high` whenever `median > 0`.
  - Rain-on-Snow benchmark yields strictly higher runoff volume than equal-depth cold rain on bare ground, with mass error `< 1e-6`.

---

## 5. Gate 5 — Global Mass Conservation & Pi-5 Performance Guardrails
- **Hard Mass-Conservation Law (ALL physics tests):**
  `abs(MassError) / max(Storage_0 + V_rain + V_inflow, 1e-3) < 1e-6` (tracked in `Float64`).
- **Node Performance Guardrail (`npm run test:perf`, non-flaky median over 50 wet steps):**
  - `256²` SWE step: target `< 8 ms` (ensures smooth interactive runs on Raspberry Pi 5).
  - `512²` SWE step: target `< 30 ms` on laptop CPU.
  - Zero heap growth across 200 steady-state steps (confirms zero-copy scratch reuse).
- **Compute-backend parity (Session 25, `tests/physics/wasmBackendParity.test.ts`):** every alternative `ComputeBackend` must match `CpuTsBackend` **bit for bit** (stronger than the `< 1e-6` floor): all 6 presets fully coupled (rain, subsurface, buildings, snow, defences), a Ritter dam break over a sub-grid weir, an inflow hydrograph + lake-at-rest island basin — identical `h/qx/qy/theta/canopy/snow/activeTiles`, `dtUsed`, `maxVel` and Float64 ledger totals; WASM `cbrt` = `Math.cbrt` on 200 k samples + specials. No tolerance may be widened to make a faster backend pass.
- **Backend speed record (`tests/perf/wasmBackendPerf.test.ts`):** interleaved TS/WASM median batches at 256²/512²/1024² (wet SWE step + coupled pi5 valley); guardrail: WASM wet-step speed-up `> 1.5×` at 256² (measured ~4×).
