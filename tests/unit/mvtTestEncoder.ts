/** Tiny MVT 2.1 encoder for tests only (the app decodes tiles, it never writes them). */

export interface TestFeature {
  readonly id?: number;
  readonly type: 1 | 2 | 3;
  readonly props: Readonly<Record<string, string | number | boolean>>;
  /** Tile-unit parts: points, lines or rings (rings without the repeated closing point). */
  readonly parts: ReadonlyArray<ReadonlyArray<readonly [number, number]>>;
}

export interface TestLayer {
  readonly name: string;
  readonly extent?: number;
  readonly features: readonly TestFeature[];
}

function varint(n: number, out: number[]): void {
  let v = n;
  while (v >= 0x80) {
    out.push((v % 0x80) | 0x80);
    v = Math.floor(v / 0x80);
  }
  out.push(v);
}

function key(field: number, wire: number, out: number[]): void {
  varint(field * 8 + wire, out);
}

function lenField(field: number, payload: readonly number[], out: number[]): void {
  key(field, 2, out);
  varint(payload.length, out);
  out.push(...payload);
}

const zz = (n: number): number => (n >= 0 ? n * 2 : -n * 2 - 1);

function encodeValue(v: string | number | boolean): number[] {
  const out: number[] = [];
  if (typeof v === 'string') lenField(1, [...new TextEncoder().encode(v)], out);
  else if (typeof v === 'boolean') { key(7, 0, out); varint(v ? 1 : 0, out); }
  else if (Number.isInteger(v)) { key(6, 0, out); varint(zz(v), out); }
  else {
    key(3, 1, out);
    const b = new Uint8Array(8);
    new DataView(b.buffer).setFloat64(0, v, true);
    out.push(...b);
  }
  return out;
}

function encodeGeometry(f: TestFeature): number[] {
  const cmds: number[] = [];
  let x = 0;
  let y = 0;
  for (const part of f.parts) {
    const [first, ...rest] = part;
    cmds.push((1 << 3) | 1, zz(first![0] - x), zz(first![1] - y));
    [x, y] = first!;
    if (rest.length > 0) {
      cmds.push((rest.length << 3) | 2);
      for (const [px, py] of rest) { cmds.push(zz(px - x), zz(py - y)); x = px; y = py; }
    }
    if (f.type === 3) cmds.push((1 << 3) | 7);
  }
  return cmds;
}

export function encodeTestTile(layers: readonly TestLayer[]): Uint8Array<ArrayBuffer> {
  const tile: number[] = [];
  for (const layer of layers) {
    const keys: string[] = [];
    const values: Array<string | number | boolean> = [];
    const featureBytes: number[][] = [];
    for (const f of layer.features) {
      const tags: number[] = [];
      for (const [k, v] of Object.entries(f.props)) {
        let ki = keys.indexOf(k); if (ki < 0) { ki = keys.length; keys.push(k); }
        let vi = values.indexOf(v); if (vi < 0) { vi = values.length; values.push(v); }
        tags.push(ki, vi);
      }
      const fb: number[] = [];
      if (f.id !== undefined) { key(1, 0, fb); varint(f.id, fb); }
      const packedTags: number[] = []; tags.forEach((t) => varint(t, packedTags));
      lenField(2, packedTags, fb);
      key(3, 0, fb); varint(f.type, fb);
      const packedGeom: number[] = []; encodeGeometry(f).forEach((c) => varint(c, packedGeom));
      lenField(4, packedGeom, fb);
      featureBytes.push(fb);
    }
    const lb: number[] = [];
    key(15, 0, lb); varint(2, lb);
    lenField(1, [...new TextEncoder().encode(layer.name)], lb);
    for (const fb of featureBytes) lenField(2, fb, lb);
    for (const k of keys) lenField(3, [...new TextEncoder().encode(k)], lb);
    for (const v of values) lenField(4, encodeValue(v), lb);
    key(5, 0, lb); varint(layer.extent ?? 4096, lb);
    lenField(3, lb, tile);
  }
  return new Uint8Array(tile);
}

/** Axis-aligned rectangle ring in tile units, clockwise on screen (MVT exterior orientation). */
export function rect(x0: number, y0: number, x1: number, y1: number): Array<readonly [number, number]> {
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
}

/** Same rectangle, counter-clockwise on screen (MVT hole orientation). */
export function hole(x0: number, y0: number, x1: number, y1: number): Array<readonly [number, number]> {
  return [[x0, y0], [x0, y1], [x1, y1], [x1, y0]];
}
