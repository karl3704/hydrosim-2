/** Session 28.1: building-level hazard rules (cellar damage threshold, depth above the floor on slopes). */

/**
 * Session 28.1: water in a cellar counts as building damage only once it stands at least
 * 10 cm deep on the cellar floor (a damp floor or a few litres through a light well do not).
 */
export const CELLAR_DAMAGE_THRESHOLD_M = 0.1;

/**
 * Session 28.1: water depth above a building's floor seen from one wet cell at its wall.
 * The floor sits at the mean footprint ground; on a slope the uphill neighbour cell lies higher,
 * so `z + h - floor` alone turned a 1 mm rain film there into metres "above the floor".
 * Water inside cannot stand deeper than the water outside the wall, hence the cap at `h`.
 */
export function computeDepthAboveFloorM(groundM: number, depthM: number, floorElevationM: number): number {
  const above = groundM + depthM - floorElevationM;
  return above <= 0 ? 0 : above < depthM ? above : depthM;
}

/** Cellar fill fraction that counts as damage: 0 below 10 cm standing water, else volume / capacity. */
export function computeDamagingCellarFraction(cellarVolumeM3: number, cellarCapacityM3: number, footprintAreaM2: number): number {
  if (!(cellarCapacityM3 > 0) || !(footprintAreaM2 > 0) || !(cellarVolumeM3 > 0)) return 0;
  if (cellarVolumeM3 / footprintAreaM2 < CELLAR_DAMAGE_THRESHOLD_M) return 0;
  return Math.min(1, cellarVolumeM3 / cellarCapacityM3);
}
