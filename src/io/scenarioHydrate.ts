import {
  barrierXIndex,
  barrierYIndex,
  createSimStateArena,
  type ArenaFieldAllocator,
  layerIndex,
  type SimStateArena,
} from '../core/state/arena';
import {
  applySoilProfileToArena,
  getSoilMaterial,
  type SoilLayerTemplate,
  type SoilMaterialId,
} from '../core/state/soilProfiles';
import { rebuildActiveTiles } from '../core/state/tileMask';
import { VEGETATION_SPECS } from '../core/state/vegetationSpecs';
import { initializeWaterTable, type WaterTableInitResult } from '../core/subsurface/waterTableInit';
import { syncVegetationSeason } from '../core/vegetation/interception';
import { decodeFloat32Base64, decodeFloat32Rle, decodeUint8Rle } from './rasterEncoding';
import { applyScenarioDomain } from './scenarioDomain';
import { type ScenarioFileV1 } from './scenarioTypes';

export interface HydratedScenario {
  readonly arena: SimStateArena;
  readonly waterTableResult: WaterTableInitResult | null;
}

interface ResolvedSoilLayer {
  readonly matId: SoilMaterialId;
  readonly dz: number;
  readonly phi: number;
  readonly ks: number;
  readonly theta: number;
}

function resolveProfileColumns(
  profiles: readonly (readonly SoilLayerTemplate[])[],
  nLayers: number,
): ResolvedSoilLayer[][] {
  return profiles.map((cols) => {
    if (cols.length !== nLayers) {
      throw new RangeError(`Soil profile layer count (${cols.length}) must match nLayers (${nLayers}).`);
    }
    return cols.map((layer) => {
      const mat = getSoilMaterial(layer.materialId);
      const phi = layer.porosity ?? mat.porosity;
      const ks = layer.ks ?? mat.ks;
      const res = Math.min(mat.residualTheta, phi);
      const theta =
        layer.initialSaturation !== undefined
          ? res + Math.max(0, Math.min(1, layer.initialSaturation)) * (phi - res)
          : Math.min(mat.fieldCapacity, phi);
      return { matId: mat.id, dz: layer.thicknessM, phi, ks, theta };
    });
  });
}

export interface HydrateOptions {
  /** Optional placement of the SWE hot fields (e.g. the WebAssembly compute backend's linear memory). */
  readonly allocator?: ArenaFieldAllocator;
}

/** Hydrates a validated ScenarioFileV1 into a ready-to-run SimStateArena. */
export function hydrateScenarioToArena(scenario: ScenarioFileV1, options: HydrateOptions = {}): HydratedScenario {
  const arena = createSimStateArena(scenario.grid, options.allocator);
  const { nx, ny, nLayers } = arena.config;
  const { cellCount } = arena;
  const { rasters } = scenario;

  arena.z.set(decodeFloat32Base64(rasters.elevationB64, cellCount, 'rasters.elevationB64'));
  applySoilProfileToArena(arena, scenario.soilTemplates);

  if (rasters.soilProfileIndexRle && scenario.soilProfiles && scenario.soilProfiles.length > 0) {
    const resolvedAlts = resolveProfileColumns(scenario.soilProfiles, nLayers);
    const profileIdx = decodeUint8Rle(
      rasters.soilProfileIndexRle,
      cellCount,
      'rasters.soilProfileIndexRle',
      resolvedAlts.length,
    );
    for (let i = 0; i < cellCount; i++) {
      const pIdx = profileIdx[i]!;
      if (pIdx === 0) continue;
      const col = resolvedAlts[pIdx - 1]!;
      for (let l = 0; l < nLayers; l++) {
        const layer = col[l]!;
        const idx = layerIndex(cellCount, l, i);
        arena.layerDz[idx] = layer.dz;
        arena.layerPorosity[idx] = layer.phi;
        arena.layerKs[idx] = layer.ks;
        arena.layerTheta[idx] = layer.theta;
        arena.layerMatId[idx] = layer.matId;
      }
    }
  }

  const maxVegId = VEGETATION_SPECS.length - 1;
  if (rasters.landuseRle) {
    arena.landuseId.set(decodeUint8Rle(rasters.landuseRle, cellCount, 'rasters.landuseRle'));
  }
  if (rasters.vegTypeRle) {
    arena.vegType.set(decodeUint8Rle(rasters.vegTypeRle, cellCount, 'rasters.vegTypeRle', maxVegId));
  } else if (rasters.landuseRle) {
    for (let i = 0; i < cellCount; i++) {
      const lu = arena.landuseId[i]!;
      arena.vegType[i] = lu <= maxVegId ? lu : 0;
    }
  }
  if (rasters.vegAgeRle) {
    arena.vegAge.set(decodeFloat32Rle(rasters.vegAgeRle, cellCount, 'rasters.vegAgeRle', 0));
  }

  if (rasters.barriersX) {
    for (const b of rasters.barriersX) {
      if (b.x < 0 || b.x > nx || b.y < 0 || b.y >= ny) {
        throw new RangeError(`barrierX (${b.x}, ${b.y}) outside bounds [0..${nx}] x [0..${ny - 1}].`);
      }
      arena.barrierX[barrierXIndex(nx, b.x, b.y)] = b.crestM;
    }
  }
  if (rasters.barriersY) {
    for (const b of rasters.barriersY) {
      if (b.x < 0 || b.x >= nx || b.y < 0 || b.y > ny) {
        throw new RangeError(`barrierY (${b.x}, ${b.y}) outside bounds [0..${nx - 1}] x [0..${ny}].`);
      }
      arena.barrierY[barrierYIndex(nx, b.x, b.y)] = b.crestM;
    }
  }

  syncVegetationSeason(arena, scenario.season, { updateManningN: true });

  if (rasters.initialDepthB64) {
    const initH = decodeFloat32Base64(rasters.initialDepthB64, cellCount, 'rasters.initialDepthB64');
    for (let i = 0; i < cellCount; i++) {
      const val = initH[i]!;
      if (val < 0) throw new RangeError(`rasters.initialDepthB64 contains negative depth at cell ${i}.`);
      arena.h[i] = val;
    }
  }

  if (scenario.v2Data?.snowInitMm !== undefined && scenario.v2Data.snowInitMm > 0) {
    arena.snowSwe.fill(Math.fround(scenario.v2Data.snowInitMm / 1000));
  }

  let waterTableResult: WaterTableInitResult | null = null;
  if (scenario.waterTableInit.enabled) {
    // On manually edited terrain, cap equilibrium water table at edited ground z (no artificial hill-foot moats, P1-8)
    const effectiveSeedRiverDepthM = scenario.provenance?.manualEditsApplied
      ? 0
      : (scenario.waterTableInit.seedRiverDepthM ?? 0);
    waterTableResult = initializeWaterTable(arena, scenario.waterTableInit, {
      seedRiverDepthM: effectiveSeedRiverDepthM,
      smoothingLengthM: scenario.waterTableInit.smoothingLengthM,
      spinUpSteps: scenario.waterTableInit.spinUpSteps ?? 0,
    });
  }

  // Map shape last: empties & seals outside cells after the initial water table (Session 25.1).
  applyScenarioDomain(arena, scenario);
  rebuildActiveTiles(arena, { wetEps: 0, halo: 'cardinal' });
  return { arena, waterTableResult };
}
