import { type Locale, type Translator } from '../../i18n/i18n';
import { type ControllerNotice } from '../simControllerState';

/** Formats a typed ControllerNotice into localized, plain-language UI copy. */
export function formatNoticeMessage(notice: ControllerNotice, locale: Locale, t: Translator): string {
  const localizedName = notice.localizedName ? notice.localizedName[locale] : notice.detail;
  const localizedSizeKb = notice.sizeKb
    ? (locale === 'de' ? notice.sizeKb.replace('.', ',') : notice.sizeKb)
    : '0';
  const localizedDxM = notice.dxM
    ? (locale === 'de' ? notice.dxM.replace('.', ',') : notice.dxM)
    : '1';
  switch (notice.code) {
    case 'imported':
      return t('panel.io.imported', { name: localizedName });
    case 'lidar_imported':
      return t('panel.lidar.imported', {
        name: localizedName,
        grid: notice.gridLabel ?? '',
        dx: localizedDxM,
      });
    case 'open_data_imported':
      return t('panel.openData.imported', {
        name: localizedName,
        grid: notice.gridLabel ?? '',
        dx: localizedDxM,
      });
    case 'new_map_created':
      return t('panel.newMap.created', { name: localizedName, grid: notice.gridLabel ?? '', dx: localizedDxM });
    case 'exported':
      return t('panel.io.exported', { name: localizedName, sizeKb: localizedSizeKb });
    case 'import_not_json':
      return t('error.importNotJson');
    case 'import_schema':
    case 'import_error':
      return t('error.importSchema');
    case 'lidar_unsupported':
      return t('error.lidarUnsupported');
    case 'lidar_empty':
      return t('error.lidarEmpty');
    case 'lidar_parse_error':
      return t('error.lidarParse');
    case 'open_data_invalid_bbox':
      return t('error.openDataInvalidBbox');
    case 'open_data_bbox_too_large':
      return t('error.openDataTooLarge');
    case 'open_data_network_error':
      return t('error.openDataNetwork');
    case 'open_data_empty':
      return t('error.openDataEmpty');
    case 'open_data_decode_error':
      return t('error.openDataDecode');
    case 'export_error':
      return t('panel.io.exportError', { reason: t('error.editorGeneric') });
    case 'building_overlap':
      return t('error.buildingOverlap', { id: notice.buildingId ?? '' });
    case 'off_map_click':
      return t('error.offMapClick');
    case 'worker_error':
      return t('error.workerGeneric');
    case 'editor_error':
      return t('error.editorGeneric');
    case 'hyetograph_error':
      return t('storm.errorPrefix', { reason: t('error.editorGeneric') });
  }
}
