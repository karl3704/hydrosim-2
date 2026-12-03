import { deflateSync } from 'node:zlib';
import { writeArrayBuffer } from 'geotiff';
import { type FetchLike } from '../../src/io/openData/demFetcher';
import { type WorkerCommand, type WorkerEvent } from '../../src/worker/protocol';
import { SimWorkerClient, type WorkerPortLike } from '../../src/worker/workerClient';
import { SimWorkerRuntime } from '../../src/worker/workerRuntime';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

/** Encodes a real 8-bit RGB PNG (colorType 2, filter 0 or 1) for deterministic Terrarium tests. */
export function encodeTestRgbPng(width: number, height: number, rgb: Uint8Array, filterType: 0 | 1 = 0): ArrayBuffer {
  const stride = width * 3;
  const raw = new Uint8Array(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const dstRow = y * (1 + stride);
    const srcRow = y * stride;
    raw[dstRow] = filterType;
    for (let x = 0; x < stride; x++) {
      const cur = rgb[srcRow + x]!;
      const left = filterType === 1 && x >= 3 ? rgb[srcRow + x - 3]! : 0;
      raw[dstRow + 1 + x] = (cur - left) & 0xff;
    }
  }
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = new Uint8Array(deflateSync(raw));
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunks = [sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', new Uint8Array(0))];
  const total = chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out.buffer;
}

export function encodeTerrariumTilePng(elevationFn: (px: number, py: number) => number, filterType: 0 | 1 = 0): ArrayBuffer {
  const rgb = new Uint8Array(256 * 256 * 3);
  for (let y = 0; y < 256; y++) {
    for (let x = 0; x < 256; x++) {
      const elev = elevationFn(x, y);
      const scaled = Math.max(0, Math.min(256 * 256 * 256 - 1, Math.round((elev + 32768) * 256)));
      const o = (y * 256 + x) * 3;
      rgb[o] = (scaled >>> 16) & 0xff;
      rgb[o + 1] = (scaled >>> 8) & 0xff;
      rgb[o + 2] = scaled & 0xff;
    }
  }
  return encodeTestRgbPng(256, 256, rgb, filterType);
}

export function buildRangeFetchMock(files: ReadonlyMap<string, ArrayBuffer>, seenRanges: string[]): FetchLike {
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const buf = files.get(url);
    if (!buf) return new Response('Not Found', { status: 404 });
    const range = new Headers(init?.headers).get('range');
    if (range) {
      seenRanges.push(range);
      const match = /^bytes=(\d+)-(\d*)$/.exec(range.trim());
      if (match) {
        const start = Number(match[1]);
        const end = match[2] ? Math.min(buf.byteLength - 1, Number(match[2])) : buf.byteLength - 1;
        const slice = buf.slice(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            'Content-Range': `bytes ${start}-${end}/${buf.byteLength}`,
            'Content-Length': String(slice.byteLength),
            'Accept-Ranges': 'bytes',
          },
        });
      }
    }
    return new Response(buf.slice(0), {
      status: 200,
      headers: { 'Content-Length': String(buf.byteLength), 'Accept-Ranges': 'bytes' },
    });
  };
}

export function buildSyntheticCogTile(lonFloor: number, latFloor: number, width: number, height: number): ArrayBuffer {
  const data = new Float32Array(width * height);
  const resX = 1 / width;
  const resY = 1 / height;
  for (let y = 0; y < height; y++) {
    const lat = latFloor + 1 - (y + 0.5) * resY;
    for (let x = 0; x < width; x++) {
      const lon = lonFloor + (x + 0.5) * resX;
      data[y * width + x] = x === 0 && y === 0 ? -9999 : Math.fround(150 + (lon - lonFloor) * 40 + (lat - latFloor) * 60);
    }
  }
  return writeArrayBuffer(data, {
    width, height, BitsPerSample: [32], SampleFormat: [3], SamplesPerPixel: 1,
    ModelPixelScale: [resX, resY, 0], ModelTiepoint: [0, 0, 0, lonFloor, latFloor + 1, 0],
    GTModelTypeGeoKey: 2, GeographicTypeGeoKey: 4326, GDAL_NODATA: '-9999',
  });
}

export function createInProcessWorkerPair(): { client: SimWorkerClient; runtime: SimWorkerRuntime } {
  const listeners = new Set<(ev: MessageEvent<WorkerEvent>) => void>();
  const runtime = new SimWorkerRuntime({
    postEvent: (event, transfer) => {
      const delivered = structuredClone(event, { transfer });
      for (const listener of listeners) listener({ data: delivered } as MessageEvent<WorkerEvent>);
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
