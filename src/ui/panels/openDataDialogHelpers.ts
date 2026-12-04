import { computeBboxMetrics, OpenDataDemError, type GeoBbox } from '../../io/openData/demFetcher';
import { type OpenDataErrorKey } from './OpenDataMapStage';

/** Map zoom that shows the whole selection. */
export function zoomForBbox(bbox: GeoBbox): number {
  const m = computeBboxMetrics(bbox);
  const maxSpan = Math.max(m.widthM, m.heightM);
  if (maxSpan <= 1_800) return 14;
  if (maxSpan <= 4_500) return 13;
  if (maxSpan <= 10_000) return 12;
  return 11;
}

/** Plain-language error key for a failed elevation download. */
export function errorKeyForOpenData(err: unknown): OpenDataErrorKey {
  if (err instanceof OpenDataDemError) {
    if (err.code === 'open_data_invalid_bbox') return 'error.openDataInvalidBbox';
    if (err.code === 'open_data_bbox_too_large') return 'error.openDataTooLarge';
    if (err.code === 'open_data_empty') return 'error.openDataEmpty';
    if (err.code === 'open_data_decode_error') return 'error.openDataDecode';
  }
  return 'error.openDataNetwork';
}
