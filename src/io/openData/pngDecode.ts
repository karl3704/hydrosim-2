import { OpenDataDemError } from './geoBbox';

export interface DecodedRgbaImage {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray;
}

export type PngDecoderFn = (bytes: ArrayBuffer) => Promise<DecodedRgbaImage>;

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

/** Decodes a single AWS Terrarium (Mapzen) RGB pixel into elevation in meters. */
export function decodeTerrariumPixel(r: number, g: number, b: number): number {
  return r * 256 + g + b / 256 - 32768;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

async function inflateZlib(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream !== 'function') {
    throw new OpenDataDemError('open_data_decode_error', 'DecompressionStream is unavailable in this runtime.');
  }
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  const stream = new Response(copy).body!.pipeThrough(new DecompressionStream('deflate'));
  const ab = await new Response(stream).arrayBuffer();
  return new Uint8Array(ab);
}

/** Pure-TypeScript PNG decoder supporting 8-bit RGB (type 2) and RGBA (type 6) non-interlaced tiles. */
export async function decodePngFallback(bytes: ArrayBuffer): Promise<DecodedRgbaImage> {
  const data = new Uint8Array(bytes);
  if (data.byteLength < 33) {
    throw new OpenDataDemError('open_data_decode_error', 'PNG buffer is too short.');
  }
  for (let i = 0; i < PNG_SIG.length; i++) {
    if (data[i] !== PNG_SIG[i]) {
      throw new OpenDataDemError('open_data_decode_error', 'Invalid PNG signature.');
    }
  }

  const view = new DataView(bytes);
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks: Uint8Array[] = [];
  let totalIdat = 0;

  let offset = 8;
  while (offset + 12 <= data.byteLength) {
    const len = view.getUint32(offset, false);
    const type = String.fromCharCode(
      data[offset + 4]!, data[offset + 5]!, data[offset + 6]!, data[offset + 7]!,
    );
    const chunkStart = offset + 8;
    const chunkEnd = chunkStart + len;
    if (chunkEnd + 4 > data.byteLength) {
      throw new OpenDataDemError('open_data_decode_error', 'Truncated PNG chunk.');
    }
    if (type === 'IHDR') {
      width = view.getUint32(chunkStart, false);
      height = view.getUint32(chunkStart + 4, false);
      bitDepth = data[chunkStart + 8]!;
      colorType = data[chunkStart + 9]!;
      interlace = data[chunkStart + 12]!;
    } else if (type === 'IDAT') {
      idatChunks.push(data.subarray(chunkStart, chunkEnd));
      totalIdat += len;
    } else if (type === 'IEND') {
      break;
    }
    offset = chunkEnd + 4;
  }

  if (width <= 0 || height <= 0 || bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || interlace !== 0) {
    throw new OpenDataDemError(
      'open_data_decode_error',
      `Unsupported PNG format (${width}x${height}, depth=${bitDepth}, color=${colorType}, interlace=${interlace}).`,
    );
  }

  const compressed = new Uint8Array(totalIdat);
  let writePos = 0;
  for (const chunk of idatChunks) {
    compressed.set(chunk, writePos);
    writePos += chunk.byteLength;
  }
  const inflated = await inflateZlib(compressed);

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const expectedLen = height * (1 + stride);
  if (inflated.byteLength < expectedLen) {
    throw new OpenDataDemError('open_data_decode_error', 'Inflated PNG stream is shorter than expected.');
  }

  const recon = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (stride + 1)]!;
    const srcOff = y * (stride + 1) + 1;
    const rowOff = y * stride;
    const prevOff = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const raw = inflated[srcOff + x]!;
      const a = x >= bpp ? recon[rowOff + x - bpp]! : 0;
      const b = y > 0 ? recon[prevOff + x]! : 0;
      const c = y > 0 && x >= bpp ? recon[prevOff + x - bpp]! : 0;
      let val = raw;
      if (filter === 1) val = (raw + a) & 0xff;
      else if (filter === 2) val = (raw + b) & 0xff;
      else if (filter === 3) val = (raw + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (raw + paethPredictor(a, b, c)) & 0xff;
      else if (filter !== 0) {
        throw new OpenDataDemError('open_data_decode_error', `Unsupported PNG scanline filter ${filter}.`);
      }
      recon[rowOff + x] = val;
    }
  }

  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0, p = 0; i < width * height; i++, p += bpp) {
    const o = i * 4;
    rgba[o] = recon[p]!;
    rgba[o + 1] = recon[p + 1]!;
    rgba[o + 2] = recon[p + 2]!;
    rgba[o + 3] = bpp === 4 ? recon[p + 3]! : 255;
  }
  return { width, height, rgba };
}

/** Decodes PNG tile bytes via native browser canvas when available, falling back to pure-TS decoder. */
export async function decodePngToRgba(bytes: ArrayBuffer): Promise<DecodedRgbaImage> {
  if (typeof createImageBitmap === 'function' && typeof Blob === 'function') {
    let bitmap: ImageBitmap | null = null;
    try {
      bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const { width, height } = bitmap;
      if (typeof OffscreenCanvas === 'function') {
        const canvas = new OffscreenCanvas(width, height);
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(bitmap, 0, 0);
          return { width, height, rgba: ctx.getImageData(0, 0, width, height).data };
        }
      }
      if (typeof document !== 'undefined') {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(bitmap, 0, 0);
          return { width, height, rgba: ctx.getImageData(0, 0, width, height).data };
        }
      }
    } catch {
      // Fall through to pure-TS PNG decoder below
    } finally {
      bitmap?.close();
    }
  }
  return decodePngFallback(bytes);
}
