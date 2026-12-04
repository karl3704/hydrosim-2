const B64_CHUNK_BYTES = 8_192;

/** 1 for every standard Base64 alphabet char code (A-Z, a-z, 0-9, '+', '/'), else 0. */
const B64_ALPHABET = (() => {
  const table = new Uint8Array(128);
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let i = 0; i < chars.length; i++) table[chars.charCodeAt(i)] = 1;
  return table;
})();

/**
 * Linear-time strict Base64 shape check (length % 4 === 0, alphabet only, '=' padding only at the end).
 * Replaces a backtracking RegExp that overflowed the regex stack on 1024x1024 rasters (~5.6 M chars).
 */
function isStrictBase64(clean: string): boolean {
  const len = clean.length;
  if (len % 4 !== 0) return false;
  let pad = 0;
  if (clean.charCodeAt(len - 1) === 61) pad = clean.charCodeAt(len - 2) === 61 ? 2 : 1;
  const dataEnd = len - pad;
  for (let i = 0; i < dataEnd; i++) {
    const code = clean.charCodeAt(i);
    if (code >= 128 || B64_ALPHABET[code] !== 1) return false;
  }
  return true;
}

const IS_LITTLE_ENDIAN = (() => {
  const probe = new Uint16Array([0x0102]);
  return new Uint8Array(probe.buffer)[0] === 0x02;
})();

/** Encodes raw bytes to standard Base64 in fixed-size chunks (safe for 4+ MB arrays in browser & Node). */
export function encodeBytesBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += B64_CHUNK_BYTES) {
    const end = Math.min(offset + B64_CHUNK_BYTES, bytes.length);
    parts.push(String.fromCharCode(...bytes.subarray(offset, end)));
  }
  return btoa(parts.join(''));
}

/** Decodes a standard Base64 string into a Uint8Array with strict format validation. */
export function decodeBytesBase64(b64: string, fieldName = 'base64'): Uint8Array {
  if (typeof b64 !== 'string') {
    throw new TypeError(`${fieldName} must be a Base64 string.`);
  }
  const clean = b64.trim();
  if (clean.length === 0) return new Uint8Array(0);
  if (!isStrictBase64(clean)) {
    throw new RangeError(`${fieldName} is not valid Base64.`);
  }
  const binary = atob(clean);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/** Encodes a Float32Array into deterministic little-endian IEEE-754 Base64. */
export function encodeFloat32Base64(data: Float32Array): string {
  if (data.length === 0) return '';
  if (IS_LITTLE_ENDIAN) {
    const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return encodeBytesBase64(view);
  }
  const raw = new Uint8Array(data.length * 4);
  const dv = new DataView(raw.buffer);
  for (let i = 0; i < data.length; i++) {
    dv.setFloat32(i * 4, data[i]!, true);
  }
  return encodeBytesBase64(raw);
}

/** Decodes a little-endian IEEE-754 Base64 string into a Float32Array with length & finiteness checks. */
export function decodeFloat32Base64(
  b64: string,
  expectedLength: number,
  fieldName = 'float32B64',
  options: { readonly requireFinite?: boolean } = {},
): Float32Array {
  const bytes = decodeBytesBase64(b64, fieldName);
  const expectedBytes = expectedLength * 4;
  if (bytes.byteLength !== expectedBytes) {
    throw new RangeError(
      `${fieldName} decoded to ${bytes.byteLength} bytes, expected ${expectedBytes} (${expectedLength} float32 values).`,
    );
  }
  const out = new Float32Array(expectedLength);
  if (IS_LITTLE_ENDIAN) {
    new Uint8Array(out.buffer).set(bytes);
  } else {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < expectedLength; i++) {
      out[i] = dv.getFloat32(i * 4, true);
    }
  }
  if (options.requireFinite ?? true) {
    for (let i = 0; i < expectedLength; i++) {
      if (!Number.isFinite(out[i]!)) {
        throw new RangeError(`${fieldName} contains non-finite value at index ${i}.`);
      }
    }
  }
  return out;
}

/** Run-length encodes a Uint8Array into alternating [value, count, value, count, ...]. */
export function encodeUint8Rle(data: Uint8Array): number[] {
  const runs: number[] = [];
  if (data.length === 0) return runs;
  let curVal = data[0]!;
  let curCount = 1;
  for (let i = 1; i < data.length; i++) {
    const v = data[i]!;
    if (v === curVal) {
      curCount++;
    } else {
      runs.push(curVal, curCount);
      curVal = v;
      curCount = 1;
    }
  }
  runs.push(curVal, curCount);
  return runs;
}

/** Decodes alternating [value, count, ...] RLE into a Uint8Array with strict bounds checking. */
export function decodeUint8Rle(
  runs: readonly number[],
  expectedLength: number,
  fieldName = 'uint8Rle',
  maxValue = 255,
): Uint8Array {
  if (!Array.isArray(runs) || runs.length % 2 !== 0) {
    throw new RangeError(`${fieldName} must be an even-length [value, count, ...] array.`);
  }
  const out = new Uint8Array(expectedLength);
  let cursor = 0;
  for (let i = 0; i < runs.length; i += 2) {
    const val = runs[i]!;
    const count = runs[i + 1]!;
    if (!Number.isInteger(val) || val < 0 || val > maxValue) {
      throw new RangeError(`${fieldName} value at pair ${i / 2} must be integer in [0, ${maxValue}], got ${val}.`);
    }
    if (!Number.isInteger(count) || count <= 0) {
      throw new RangeError(`${fieldName} run count at pair ${i / 2} must be positive integer, got ${count}.`);
    }
    if (cursor + count > expectedLength) {
      throw new RangeError(`${fieldName} exceeds expected length ${expectedLength}.`);
    }
    out.fill(val, cursor, cursor + count);
    cursor += count;
  }
  if (cursor !== expectedLength) {
    throw new RangeError(`${fieldName} decoded to ${cursor} cells, expected ${expectedLength}.`);
  }
  return out;
}

/** Run-length encodes a Float32Array into alternating [value, count, ...] pairs. */
export function encodeFloat32Rle(data: Float32Array): number[] {
  const runs: number[] = [];
  if (data.length === 0) return runs;
  let curVal = data[0]!;
  let curCount = 1;
  for (let i = 1; i < data.length; i++) {
    const v = data[i]!;
    if (v === curVal) {
      curCount++;
    } else {
      runs.push(curVal, curCount);
      curVal = v;
      curCount = 1;
    }
  }
  runs.push(curVal, curCount);
  return runs;
}

/** Decodes alternating [value, count, ...] RLE into a Float32Array with finiteness & bounds validation. */
export function decodeFloat32Rle(
  runs: readonly number[],
  expectedLength: number,
  fieldName = 'float32Rle',
  minValue = Number.NEGATIVE_INFINITY,
  maxValue = Number.POSITIVE_INFINITY,
): Float32Array {
  if (!Array.isArray(runs) || runs.length % 2 !== 0) {
    throw new RangeError(`${fieldName} must be an even-length [value, count, ...] array.`);
  }
  const out = new Float32Array(expectedLength);
  let cursor = 0;
  for (let i = 0; i < runs.length; i += 2) {
    const val = runs[i]!;
    const count = runs[i + 1]!;
    if (!Number.isFinite(val) || val < minValue || val > maxValue) {
      throw new RangeError(
        `${fieldName} value at pair ${i / 2} must be finite in [${minValue}, ${maxValue}], got ${val}.`,
      );
    }
    if (!Number.isInteger(count) || count <= 0) {
      throw new RangeError(`${fieldName} run count at pair ${i / 2} must be positive integer, got ${count}.`);
    }
    if (cursor + count > expectedLength) {
      throw new RangeError(`${fieldName} exceeds expected length ${expectedLength}.`);
    }
    out.fill(Math.fround(val), cursor, cursor + count);
    cursor += count;
  }
  if (cursor !== expectedLength) {
    throw new RangeError(`${fieldName} decoded to ${cursor} cells, expected ${expectedLength}.`);
  }
  return out;
}
