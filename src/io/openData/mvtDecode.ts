/**
 * Zero-dependency Mapbox Vector Tile (MVT 2.1) decoder: protobuf wire format → layers → features with
 * integer tile-space geometry. Only what the open-data importer needs (no styling, no re-encoding).
 * Spec: https://github.com/mapbox/vector-tile-spec/tree/master/2.1
 */

export type MvtValue = string | number | boolean;

/** MVT geometry types: 1 = point, 2 = line string, 3 = polygon. */
export type MvtGeomType = 0 | 1 | 2 | 3;

export interface MvtFeature {
  readonly id?: number;
  readonly type: MvtGeomType;
  readonly props: Readonly<Record<string, MvtValue>>;
  /** Parts in tile units (0..extent, buffer may go beyond): lines for type 2, rings for type 3. */
  readonly parts: ReadonlyArray<ReadonlyArray<readonly [number, number]>>;
}

export interface MvtLayer {
  readonly name: string;
  readonly extent: number;
  readonly features: readonly MvtFeature[];
}

class PbfReader {
  pos = 0;
  constructor(private readonly buf: Uint8Array, private readonly end = buf.length) {}

  eof(): boolean { return this.pos >= this.end; }

  varint(): number {
    let result = 0;
    let scale = 1;
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.end) throw new RangeError('MVT: truncated varint.');
      const byte = this.buf[this.pos++]!;
      result += (byte & 0x7f) * scale;
      if ((byte & 0x80) === 0) return result;
      scale *= 128;
    }
    throw new RangeError('MVT: varint too long.');
  }

  bytes(): Uint8Array {
    const len = this.varint();
    const start = this.pos;
    this.pos += len;
    if (this.pos > this.end) throw new RangeError('MVT: truncated length-delimited field.');
    return this.buf.subarray(start, this.pos);
  }

  fixed(size: 4 | 8): DataView {
    const view = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, size);
    this.pos += size;
    if (this.pos > this.end) throw new RangeError('MVT: truncated fixed field.');
    return view;
  }

  skip(wireType: number): void {
    if (wireType === 0) this.varint();
    else if (wireType === 1) this.pos += 8;
    else if (wireType === 2) this.pos += this.varint();
    else if (wireType === 5) this.pos += 4;
    else throw new RangeError(`MVT: unsupported wire type ${wireType}.`);
  }
}

const textDecoder = new TextDecoder();

function zigzag(n: number): number {
  return n % 2 === 0 ? n / 2 : -(n + 1) / 2;
}

function decodeValue(buf: Uint8Array): MvtValue | undefined {
  const r = new PbfReader(buf);
  let value: MvtValue | undefined;
  while (!r.eof()) {
    const key = r.varint();
    const field = Math.floor(key / 8);
    const wire = key % 8;
    if (field === 1 && wire === 2) value = textDecoder.decode(r.bytes());
    else if (field === 2 && wire === 5) value = r.fixed(4).getFloat32(0, true);
    else if (field === 3 && wire === 1) value = r.fixed(8).getFloat64(0, true);
    else if ((field === 4 || field === 5) && wire === 0) value = r.varint();
    else if (field === 6 && wire === 0) value = zigzag(r.varint());
    else if (field === 7 && wire === 0) value = r.varint() !== 0;
    else r.skip(wire);
  }
  return value;
}

/** Decodes MoveTo/LineTo/ClosePath command integers into parts (closed rings repeat no point). */
export function decodeMvtGeometry(cmds: readonly number[]): Array<Array<readonly [number, number]>> {
  const parts: Array<Array<readonly [number, number]>> = [];
  let x = 0;
  let y = 0;
  let current: Array<readonly [number, number]> | null = null;
  let i = 0;
  while (i < cmds.length) {
    const cmdInt = cmds[i++]!;
    const id = cmdInt & 0x7;
    const count = cmdInt >>> 3;
    if (id === 7) continue; // ClosePath: rings are implicitly closed.
    if (id !== 1 && id !== 2) throw new RangeError(`MVT: unknown geometry command ${id}.`);
    for (let c = 0; c < count; c++) {
      if (i + 1 >= cmds.length) throw new RangeError('MVT: truncated geometry.');
      x += zigzag(cmds[i++]!);
      y += zigzag(cmds[i++]!);
      if (id === 1 || current === null) {
        current = [];
        parts.push(current);
      }
      current.push([x, y]);
    }
  }
  return parts;
}

function readPackedVarints(buf: Uint8Array): number[] {
  const r = new PbfReader(buf);
  const out: number[] = [];
  while (!r.eof()) out.push(r.varint());
  return out;
}

function decodeFeature(buf: Uint8Array, keys: readonly string[], values: readonly (MvtValue | undefined)[]): MvtFeature {
  const r = new PbfReader(buf);
  let id: number | undefined;
  let type: MvtGeomType = 0;
  let tags: number[] = [];
  let geometry: number[] = [];
  while (!r.eof()) {
    const key = r.varint();
    const field = Math.floor(key / 8);
    const wire = key % 8;
    if (field === 1 && wire === 0) id = r.varint();
    else if (field === 2 && wire === 2) tags = readPackedVarints(r.bytes());
    else if (field === 3 && wire === 0) type = Math.min(3, r.varint()) as MvtGeomType;
    else if (field === 4 && wire === 2) geometry = readPackedVarints(r.bytes());
    else r.skip(wire);
  }
  const props: Record<string, MvtValue> = {};
  for (let t = 0; t + 1 < tags.length; t += 2) {
    const k = keys[tags[t]!];
    const v = values[tags[t + 1]!];
    if (k !== undefined && v !== undefined) props[k] = v;
  }
  return { id, type, props, parts: decodeMvtGeometry(geometry) };
}

function decodeLayer(buf: Uint8Array, wantedLayers: ReadonlySet<string> | null): MvtLayer | null {
  const r = new PbfReader(buf);
  let name = '';
  let extent = 4096;
  const featureBufs: Uint8Array[] = [];
  const keys: string[] = [];
  const values: Array<MvtValue | undefined> = [];
  while (!r.eof()) {
    const key = r.varint();
    const field = Math.floor(key / 8);
    const wire = key % 8;
    if (field === 1 && wire === 2) name = textDecoder.decode(r.bytes());
    else if (field === 2 && wire === 2) featureBufs.push(r.bytes());
    else if (field === 3 && wire === 2) keys.push(textDecoder.decode(r.bytes()));
    else if (field === 4 && wire === 2) values.push(decodeValue(r.bytes()));
    else if (field === 5 && wire === 0) extent = r.varint();
    else r.skip(wire);
  }
  if (wantedLayers && !wantedLayers.has(name)) return null;
  return { name, extent, features: featureBufs.map((fb) => decodeFeature(fb, keys, values)) };
}

/** Decodes an (uncompressed) MVT tile; `wantedLayers` skips feature decoding of every other layer. */
export function decodeMvtTile(bytes: Uint8Array, wantedLayers?: readonly string[]): MvtLayer[] {
  const wanted = wantedLayers ? new Set(wantedLayers) : null;
  const r = new PbfReader(bytes);
  const layers: MvtLayer[] = [];
  while (!r.eof()) {
    const key = r.varint();
    const field = Math.floor(key / 8);
    const wire = key % 8;
    if (field === 3 && wire === 2) {
      const layer = decodeLayer(r.bytes(), wanted);
      if (layer) layers.push(layer);
    } else {
      r.skip(wire);
    }
  }
  return layers;
}

/** Signed ring area in tile units (MVT y points down: exterior rings are positive, holes negative). */
export function mvtRingArea(ring: ReadonlyArray<readonly [number, number]>): number {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    a += ring[j]![0] * ring[i]![1] - ring[i]![0] * ring[j]![1];
  }
  return a / 2;
}
