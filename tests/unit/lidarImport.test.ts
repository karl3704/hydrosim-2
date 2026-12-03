import { writeArrayBuffer } from 'geotiff';
import { describe, expect, it } from 'vitest';
import { translate } from '../../src/i18n/i18n';
import { importEsriAsciiToScenario, parseEsriAsciiGrid } from '../../src/io/ascImport';
import { importGeoTiffToScenario, parseGeoTiffDem } from '../../src/io/geotiffImport';
import {
  computeDemSummary,
  detectImportFileKind,
  LidarImportError,
  planResampleGrid,
  resampleAndCropDem,
  type RawDemGrid,
} from '../../src/io/lidarImport';
import { decodeFloat32Base64 } from '../../src/io/rasterEncoding';
import { hydrateScenarioToArena, validateScenarioFileV1 } from '../../src/io/scenarioCodec';
import { SceneManager } from '../../src/renderer/sceneManager';
import { SimController } from '../../src/ui/simController';
import { type WorkerCommand, type WorkerEvent } from '../../src/worker/protocol';
import { SimWorkerClient, type WorkerPortLike } from '../../src/worker/workerClient';
import { SimWorkerRuntime } from '../../src/worker/workerRuntime';

function createInProcessWorkerPair(): { client: SimWorkerClient; runtime: SimWorkerRuntime } {
  const listeners = new Set<(ev: MessageEvent<WorkerEvent>) => void>();
  const runtime = new SimWorkerRuntime({
    postEvent: (event, transfer) => {
      const delivered = structuredClone(event, { transfer });
      const msgEv = { data: delivered } as MessageEvent<WorkerEvent>;
      for (const listener of listeners) listener(msgEv);
    },
  });
  const port: WorkerPortLike = {
    postMessage: (command: WorkerCommand, transfer?: Transferable[]) => {
      const xfer = transfer ?? [];
      const delivered = xfer.length > 0 ? structuredClone(command, { transfer: xfer }) : structuredClone(command);
      runtime.handleCommand(delivered);
    },
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
    terminate: () => runtime.dispose(),
  };
  return { client: new SimWorkerClient(port), runtime };
}

function buildValleyGrid(width: number, height: number, noDataBorder = false): Float32Array {
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (noDataBorder && (x === 0 || y === 0)) {
        data[y * width + x] = -9999;
        continue;
      }
      // Slopes downhill West -> East with a central valley trough along y = height / 2
      const dy = (y - height * 0.5) / Math.max(1, height * 0.5);
      const slopeX = (width - 1 - x) * 0.25;
      data[y * width + x] = Math.fround(100 + slopeX + dy * dy * 12);
    }
  }
  return data;
}

function buildEsriAsciiText(
  width: number,
  height: number,
  cellSize: number,
  data: Float32Array,
  noData = -9999,
): string {
  const lines = [
    `ncols         ${width}`,
    `nrows         ${height}`,
    `xllcorner     350000.0`,
    `yllcorner     5650000.0`,
    `cellsize      ${cellSize}`,
    `NODATA_value  ${noData}`,
  ];
  for (let y = 0; y < height; y++) {
    const row: string[] = [];
    for (let x = 0; x < width; x++) row.push(data[y * width + x]!.toFixed(2));
    lines.push(row.join(' '));
  }
  return lines.join('\r\n') + '\r\n';
}

describe('ESRI ASCII (.asc) offline LiDAR importer', () => {
  it('parses standard CRLF + BOM ESRI ASCII grids with exact north-up orientation and nodata void fill', () => {
    const raw = buildValleyGrid(64, 32, true);
    const asc = '\uFEFF' + buildEsriAsciiText(64, 32, 1.0, raw, -9999);

    const dem = parseEsriAsciiGrid(asc, { crs: 'EPSG:25832' });
    expect(dem.width).toBe(64);
    expect(dem.height).toBe(32);
    expect(dem.cellSizeX).toBe(1.0);
    expect(dem.cellSizeY).toBe(1.0);
    expect(dem.noDataValue).toBe(-9999);
    expect(dem.originX).toBe(350000);
    expect(dem.originY).toBe(5650000);
    expect(dem.data[1 * 64 + 1]).toBeCloseTo(raw[1 * 64 + 1]!, 2);

    const res = importEsriAsciiToScenario(asc, { filename: 'dgm1_ahr_tile.asc', targetSize: 32 });
    expect(res.scenario.grid.nx).toBe(32);
    expect(res.scenario.grid.ny).toBe(16);
    expect(res.scenario.grid.dx).toBeCloseTo(2.0, 3);
    expect(res.scenario.provenance?.source).toBe('local-lidar');
    expect(res.scenario.gauges.length).toBe(1);
    expect(res.scenario.gauges[0]!.labelKey).toBe('gauge.lidarOutlet');
    expect(translate('en', 'gauge.lidarOutlet')).toBe('Catchment Outlet');
    expect(translate('de', 'gauge.lidarOutlet')).toBe('Gebietsauslass');

    const decodedZ = decodeFloat32Base64(res.scenario.rasters.elevationB64, 32 * 16);
    for (let i = 0; i < decodedZ.length; i++) {
      expect(Number.isFinite(decodedZ[i]!)).toBe(true);
      expect(decodedZ[i]!).toBeGreaterThan(95);
    }
    expect(() => validateScenarioFileV1(res.scenario)).not.toThrow();
    expect(() => hydrateScenarioToArena(res.scenario)).not.toThrow();
  });

  it('supports xllcenter/yllcenter, separate dx/dy, NaN tokens, and rejects malformed/empty files', () => {
    const asc = [
      'NCOLS 4',
      'NROWS 4',
      'XLLCENTER 10',
      'YLLCENTER 20',
      'DX 2.5',
      'DY 2.5',
      '10 11 12 NaN',
      '10 11 12 13',
      '10 11 12 13',
      '10 11 12 13',
    ].join('\n');
    const dem = parseEsriAsciiGrid(asc);
    expect(dem.cellSizeX).toBe(2.5);
    expect(dem.cellSizeY).toBe(2.5);
    expect(Number.isNaN(dem.data[3]!)).toBe(true);

    const summary = computeDemSummary(dem);
    expect(summary.validCells).toBe(15);
    expect(summary.minElevationM).toBe(10);
    expect(summary.maxElevationM).toBe(13);

    expect(() => parseEsriAsciiGrid('not an asc file')).toThrowError(LidarImportError);
    expect(() => parseEsriAsciiGrid('ncols 2\nnrows 2\ncellsize 1\n1 2 3')).toThrowError(LidarImportError);

    const allNoData = 'ncols 2\nnrows 2\ncellsize 1\nNODATA_value -9999\n-9999 -9999\n-9999 -9999';
    let emptyErr: unknown = null;
    try {
      importEsriAsciiToScenario(allNoData, { targetSize: 16 });
    } catch (err) {
      emptyErr = err;
    }
    expect(emptyErr).toBeInstanceOf(LidarImportError);
    expect((emptyErr as LidarImportError).code).toBe('lidar_empty');
  });
});

describe('GeoTIFF (.tif) offline LiDAR importer', () => {
  it('parses Float32 projected EPSG:25832 GeoTIFF with GDAL_NODATA and builds ScenarioFileV1', async () => {
    const raw = buildValleyGrid(64, 64, true);
    const tiffBuffer = writeArrayBuffer(raw, {
      width: 64,
      height: 64,
      BitsPerSample: [32],
      SampleFormat: [3],
      SamplesPerPixel: 1,
      ModelPixelScale: [1.0, 1.0, 0],
      ModelTiepoint: [0, 0, 0, 350000, 5650000, 0],
      GTModelTypeGeoKey: 1,
      ProjectedCSTypeGeoKey: 25832,
      GDAL_NODATA: '-9999',
    });

    const dem = await parseGeoTiffDem(tiffBuffer);
    expect(dem.width).toBe(64);
    expect(dem.height).toBe(64);
    expect(dem.cellSizeX).toBeCloseTo(1.0, 5);
    expect(dem.cellSizeY).toBeCloseTo(1.0, 5);
    expect(dem.crs).toBe('EPSG:25832');
    expect(Number.isNaN(dem.data[0]!)).toBe(true); // Border nodata converted to NaN
    expect(dem.data[10 * 64 + 10]).toBeCloseTo(raw[10 * 64 + 10]!, 3);

    const result = await importGeoTiffToScenario(tiffBuffer, {
      filename: 'defra_lidar_1m.tif',
      targetSize: 32,
    });
    expect(result.scenario.grid.nx).toBe(32);
    expect(result.scenario.grid.ny).toBe(32);
    expect(result.scenario.grid.dx).toBeCloseTo(2.0, 3);
    expect(result.scenario.provenance?.crs).toBe('EPSG:25832');
    expect(result.scenario.provenance?.source).toBe('local-lidar');
  });

  it('converts EPSG:4326 geographic degree scales into meters and rejects invalid binary buffers', async () => {
    const raw = buildValleyGrid(32, 32, false);
    const tiffBuffer = writeArrayBuffer(raw, {
      width: 32,
      height: 32,
      BitsPerSample: [32],
      SampleFormat: [3],
      SamplesPerPixel: 1,
      ModelPixelScale: [0.00025, 0.00025, 0],
      ModelTiepoint: [0, 0, 0, 7.0, 50.0, 0],
      GTModelTypeGeoKey: 2,
      GeographicTypeGeoKey: 4326,
    });
    const dem = await parseGeoTiffDem(tiffBuffer);
    expect(dem.crs).toBe('EPSG:4326');
    expect(dem.cellSizeY).toBeCloseTo(0.00025 * 111_320, 1);
    expect(dem.cellSizeX).toBeLessThan(dem.cellSizeY);
    expect(dem.cellSizeX).toBeGreaterThan(dem.cellSizeY * 0.55);

    const garbage = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).buffer;
    await expect(parseGeoTiffDem(garbage)).rejects.toThrowError(LidarImportError);
  });
});

describe('Resampling, cropping, void filling & SimController end-to-end integration', () => {
  it('accurately crops, area-averages on downsample, bilinearly upsamples, and void-fills holes', () => {
    const data = new Float32Array(64 * 64);
    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 64; x++) {
        // Linear ramp z = 10 + 0.5 * x + 1.0 * y with a 4x4 interior nodata hole
        data[y * 64 + x] = x >= 28 && x < 32 && y >= 28 && y < 32 ? -9999 : 10 + 0.5 * x + y;
      }
    }
    const dem: RawDemGrid = {
      width: 64, height: 64, cellSizeX: 1, cellSizeY: 1, data, noDataValue: -9999, sourceFormat: 'esri-ascii',
    };

    const full = resampleAndCropDem(dem, { targetSize: 16, resampleMode: 'average' });
    expect(full.nx).toBe(16);
    expect(full.ny).toBe(16);
    expect(full.dx).toBe(4);
    expect(full.nodataFilledCells).toBeGreaterThan(0);
    // Corner (0,0) averages x in [0..3], y in [0..3]: mean = 10 + 0.5*1.5 + 1.5 = 12.25
    expect(full.elevation[0]).toBeCloseTo(12.25, 2);

    const cropped = resampleAndCropDem(dem, {
      targetSize: 16,
      crop: { xMin: 0.5, xMax: 1.0, yMin: 0.5, yMax: 1.0 },
      resampleMode: 'bilinear',
    });
    expect(cropped.dx).toBe(2);
    expect(cropped.minElevationM).toBeGreaterThan(50);

    const plan = planResampleGrid(dem, { targetSize: 32, crop: { xMin: 0, xMax: 0.5, yMin: 0, yMax: 0.5 } });
    expect(plan.nx).toBe(32);
    expect(plan.dx).toBe(1);
  });

  it('imports GeoTIFF into SimController, runs mass-conserving SWE steps, and roundtrips via Save/Load JSON', async () => {
    expect(detectImportFileKind('tile.TIF')).toBe('geotiff');
    expect(detectImportFileKind('dgm1.asc')).toBe('esri-ascii');
    expect(detectImportFileKind('saved.hydrosim.json')).toBe('scenario-json');
    expect(detectImportFileKind('photo.png')).toBe('unsupported');

    const { client } = createInProcessWorkerPair();
    const sceneManager = new SceneManager({ initialQuality: 'pi5', autoStartLoop: false });
    const controller = new SimController({ workerClient: client, renderer: sceneManager, initialQuality: 'pi5' });

    const tiffBuf = writeArrayBuffer(buildValleyGrid(48, 48, true), {
      width: 48,
      height: 48,
      BitsPerSample: [32],
      SampleFormat: [3],
      SamplesPerPixel: 1,
      ModelPixelScale: [2.0, 2.0, 0],
      ModelTiepoint: [0, 0, 0, 400000, 5600000, 0],
      GTModelTypeGeoKey: 1,
      ProjectedCSTypeGeoKey: 25832,
      GDAL_NODATA: '-9999',
    });

    const imported = await controller.importLidarBytes('ahr_dgm1.tif', tiffBuf, { targetSize: 32 });
    expect(imported).not.toBeNull();
    expect(controller.getState().activePresetId).toBeNull();
    expect(controller.getState().notice?.code).toBe('lidar_imported');
    expect(controller.getState().activeScenario?.provenance?.source).toBe('local-lidar');
    expect(controller.getState().activeScenario?.provenance?.crs).toBe('EPSG:25832');

    // Run 10 rainfall-runoff steps and check strict < 1e-6 mass conservation
    for (let i = 0; i < 10; i++) controller.stepOnce(2.0);
    const st = controller.getState();
    expect(st.telemetry!.simTimeSec).toBeGreaterThan(0);
    expect(st.telemetry!.massBalance.relativeError).toBeLessThan(1e-6);

    // Save imported LiDAR terrain to ScenarioFileV1 JSON & re-open cleanly
    const saved = controller.exportScenarioJson(false);
    expect(saved).not.toBeNull();
    expect(saved!.scenario.provenance?.source).toBe('local-lidar');
    const reopened = controller.importScenarioJson(saved!.json);
    expect(reopened).not.toBeNull();
    expect(reopened!.provenance?.source).toBe('local-lidar');
    expect(reopened!.provenance?.crs).toBe('EPSG:25832');

    // Unsupported file surfaces localized lidar_unsupported error cleanly
    const unsupported = await controller.importLidarBytes('image.png', new ArrayBuffer(16));
    expect(unsupported).toBeNull();
    expect(controller.getState().notice?.kind).toBe('error');
    expect(controller.getState().notice?.code).toBe('lidar_unsupported');

    controller.dispose();
  });
});
