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

export interface ScenarioIoSectionProps {
  readonly locale: Locale;
  readonly t: Translator;
  readonly activeScenario: ScenarioFileV1 | null;
  readonly ramWarning: boolean;
  readonly onExportJson: () => void;
  readonly onImportJsonFile: (file: File) => void;
  readonly onImportLidarDem: (dem: RawDemGrid, options: LidarImportOptions) => void;
  readonly onLidarImportError: (err: unknown) => void;
}

export function ScenarioIoSection(props: ScenarioIoSectionProps) {
  const {
    locale, t, activeScenario, ramWarning,
    onExportJson, onImportJsonFile, onImportLidarDem, onLidarImportError,
  } = props;

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const [dragging, setDragging] = useState(false);
  const [parsingLidar, setParsingLidar] = useState(false);
  const [stagedLidar, setStagedLidar] = useState<StagedLidarDem | null>(null);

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
