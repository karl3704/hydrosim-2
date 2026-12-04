import { useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import { type Locale, type Translator } from '../../i18n/i18n';
import {
  computeDemSummary,
  detectImportFileKind,
  LidarImportError,
  parseLidarBytes,
  type LidarImportOptions,
  type RawDemGrid,
} from '../../io/lidarImport';
import { type ScenarioFileV1 } from '../../io/scenarioTypes';
import { LidarImportCard, type StagedLidarDem } from './LidarImportCard';
import { type BlankMapSpec } from '../../presets/blankScenario';
import { NewMapDialog } from './NewMapDialog';
import { OpenDataBboxDialog } from './OpenDataBboxDialog';

export interface ScenarioIoSectionProps {
  readonly locale: Locale;
  readonly t: Translator;
  readonly activeScenario: ScenarioFileV1 | null;
  readonly ramWarning: boolean;
  readonly onExportJson: () => void;
  readonly onImportJsonFile: (file: File) => void;
  readonly onImportLidarDem: (dem: RawDemGrid, options: LidarImportOptions) => void;
  readonly onLidarImportError: (err: unknown) => void;
  readonly onCreateNewMap: (spec: BlankMapSpec) => void;
  readonly hasUnsavedEdits: boolean;
}

export function ScenarioIoSection(props: ScenarioIoSectionProps) {
  const {
    locale, t, activeScenario, ramWarning,
    onExportJson, onImportJsonFile, onImportLidarDem, onLidarImportError, onCreateNewMap, hasUnsavedEdits,
  } = props;

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const [dragging, setDragging] = useState(false);
  const [parsingLidar, setParsingLidar] = useState(false);
  const [stagedLidar, setStagedLidar] = useState<StagedLidarDem | null>(null);
  const [openDataOpen, setOpenDataOpen] = useState(false);
  const [newMapOpen, setNewMapOpen] = useState(false);

  const handleSelectedFile = (file: File): void => {
    const kind = detectImportFileKind(file.name);
    if (kind === 'scenario-json') {
      setStagedLidar(null);
      onImportJsonFile(file);
      return;
    }
    if (kind === 'geotiff' || kind === 'esri-ascii') {
      setParsingLidar(true);
      void file
        .arrayBuffer()
        .then((buf) => parseLidarBytes(file.name, buf))
        .then((dem) => {
          const summary = computeDemSummary(dem);
          setStagedLidar({ filename: file.name, dem, summary });
        })
        .catch((err: unknown) => {
          setStagedLidar(null);
          onLidarImportError(err);
        })
        .finally(() => setParsingLidar(false));
      return;
    }
    onLidarImportError(
      new LidarImportError('lidar_unsupported', `Unsupported file type: ${file.name}`),
    );
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    if (file) handleSelectedFile(file);
    event.target.value = '';
  };

  const handleDragEnter = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current++;
    if (!dragging) setDragging(true);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'copy';
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragging(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = 0;
    setDragging(false);
    const file = event.dataTransfer.files?.[0];
    if (file) handleSelectedFile(file);
  };

  return (
    <section className="hs-section">
      <h2 className="hs-section-title">{t('panel.io.title')}</h2>
      <div className="hs-grid-2">
        <button
          type="button"
          className="hs-btn hs-btn-compact"
          disabled={!activeScenario}
          onClick={onExportJson}
        >
          {t('panel.io.export')}
        </button>
        <button
          type="button"
          className="hs-btn hs-btn-compact"
          onClick={() => fileInputRef.current?.click()}
        >
          {t('panel.io.import')}
        </button>
      </div>

      <button
        type="button"
        className="hs-btn hs-btn-compact hs-opendata-trigger"
        onClick={() => setNewMapOpen(true)}
      >
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <path d="M2.5 12.5 6 7l3 3.2 2-2.7 2.5 5Z" />
          <path d="M8 1.8v3.4M6.3 3.5h3.4" />
        </svg>
        <span>{t('panel.newMap.openBtn')}</span>
      </button>

      <button
        type="button"
        className="hs-btn hs-btn-compact hs-opendata-trigger"
        onClick={() => setOpenDataOpen(true)}
      >
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <circle cx="8" cy="8" r="6.2" />
          <path d="M1.8 8h12.4M8 1.8c1.9 1.7 2.8 3.8 2.8 6.2S9.9 12.5 8 14.2C6.1 12.5 5.2 10.4 5.2 8S6.1 3.5 8 1.8Z" />
        </svg>
        <span>{t('panel.openData.openBtn')}</span>
      </button>

      <input
        ref={fileInputRef}
        type="file"
        accept=".json,.tif,.tiff,.asc,application/json,image/tiff"
        className="hs-sr-only"
        aria-label={t('panel.io.import')}
        onChange={handleFileChange}
      />

      <div
        className={`hs-dropzone ${dragging ? 'is-dragover' : ''}`}
        role="button"
        tabIndex={0}
        aria-label={t('panel.io.dropHint')}
        onClick={() => fileInputRef.current?.click()}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            fileInputRef.current?.click();
          }
        }}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <span className="hs-dropzone-label">
          {parsingLidar
            ? t('panel.lidar.reading')
            : dragging
              ? t('panel.io.dropActive')
              : t('panel.io.dropHint')}
        </span>
        <span className="hs-dropzone-sub">{t('panel.io.dropFormats')}</span>
      </div>

      {stagedLidar ? (
        <LidarImportCard
          locale={locale}
          t={t}
          staged={stagedLidar}
          onConfirmImport={(dem, opts) => {
            onImportLidarDem(dem, opts);
            setStagedLidar(null);
          }}
          onCancel={() => setStagedLidar(null)}
        />
      ) : null}

      <NewMapDialog
        open={newMapOpen}
        locale={locale}
        t={t}
        hasUnsavedEdits={hasUnsavedEdits}
        onClose={() => setNewMapOpen(false)}
        onCreate={onCreateNewMap}
      />

      <OpenDataBboxDialog
        open={openDataOpen}
        locale={locale}
        t={t}
        onClose={() => setOpenDataOpen(false)}
        onConfirmImport={(dem, opts) => {
          onImportLidarDem(dem, opts);
          setStagedLidar(null);
        }}
      />

      {ramWarning && activeScenario ? (
        <div className="hs-banner hs-banner-warn" role="alert">
          <span>
            {t('warning.ramHigh', {
              nx: activeScenario.grid.nx,
              ny: activeScenario.grid.ny,
              layers: activeScenario.grid.nLayers,
            })}
          </span>
        </div>
      ) : null}
    </section>
  );
}
