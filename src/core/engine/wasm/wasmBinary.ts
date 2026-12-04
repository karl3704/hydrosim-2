/**
 * Minimal dependency-free WebAssembly binary encoder (MVP + bulk-memory `memory.fill`).
 *
 * Input: a list of function definitions (signature, locals, raw body bytes) and one imported linear memory.
 * Output: the `.wasm` module bytes. Used to build the SWE kernels at runtime so the project needs no
 * external toolchain (no Emscripten/AssemblyScript), works identically in Node and the browser Worker,
 * and inlines into the single-file offline build without a separate `.wasm` asset.
 */

export const I32 = 0x7f;
export const I64 = 0x7e;
export const F32 = 0x7d;
export const F64 = 0x7c;
export type ValType = typeof I32 | typeof I64 | typeof F32 | typeof F64;

export interface WasmFunctionDef {
  readonly name: string;
  readonly params: readonly ValType[];
  readonly results: readonly ValType[];
  readonly locals: readonly ValType[];
  /** Instruction bytes WITHOUT the trailing `end` (0x0b) — the encoder appends it. */
  readonly body: readonly number[];
  readonly exported: boolean;
}

export interface WasmMemoryImport {
  readonly module: string;
  readonly name: string;
  readonly minPages: number;
}

/** Unsigned LEB128 (u32 range). */
export function writeUleb(out: number[], value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new RangeError(`uleb out of range: ${value}`);
  let v = value;
  do {
    let byte = v & 0x7f;
    v = Math.floor(v / 128);
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
}

/** Signed LEB128 for 32- and 64-bit integer constants (BigInt keeps 64-bit masks exact). */
export function writeSleb(out: number[], value: number | bigint): void {
  let v = BigInt(value);
  for (;;) {
    const byte = Number(v & 0x7fn);
    v >>= 7n;
    const signBitSet = (byte & 0x40) !== 0;
    if ((v === 0n && !signBitSet) || (v === -1n && signBitSet)) {
      out.push(byte);
      return;
    }
    out.push(byte | 0x80);
  }
}

const F64_SCRATCH = new DataView(new ArrayBuffer(8));

/** Little-endian IEEE-754 binary64 immediate (bit-exact, including the sign of zero). */
export function writeF64(out: number[], value: number): void {
  F64_SCRATCH.setFloat64(0, value, true);
  for (let i = 0; i < 8; i++) out.push(F64_SCRATCH.getUint8(i));
}

function writeName(out: number[], name: string): void {
  const bytes = new TextEncoder().encode(name);
  writeUleb(out, bytes.length);
  for (const b of bytes) out.push(b);
}

function writeSection(out: number[], id: number, payload: number[]): void {
  out.push(id);
  writeUleb(out, payload.length);
  for (const b of payload) out.push(b);
}

function encodeLocals(locals: readonly ValType[]): number[] {
  const groups: Array<{ type: ValType; count: number }> = [];
  for (const t of locals) {
    const last = groups[groups.length - 1];
    if (last && last.type === t) last.count++;
    else groups.push({ type: t, count: 1 });
  }
  const out: number[] = [];
  writeUleb(out, groups.length);
  for (const g of groups) {
    writeUleb(out, g.count);
    out.push(g.type);
  }
  return out;
}

/** Assembles a complete module: one type per function, one imported memory, exported functions by name. */
export function assembleWasmModule(funcs: readonly WasmFunctionDef[], memory: WasmMemoryImport): Uint8Array {
  const out: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

  const types: number[] = [];
  writeUleb(types, funcs.length);
  for (const f of funcs) {
    types.push(0x60);
    writeUleb(types, f.params.length);
    for (const p of f.params) types.push(p);
    writeUleb(types, f.results.length);
    for (const r of f.results) types.push(r);
  }
  writeSection(out, 1, types);

  const imports: number[] = [];
  writeUleb(imports, 1);
  writeName(imports, memory.module);
  writeName(imports, memory.name);
  imports.push(0x02, 0x00);
  writeUleb(imports, memory.minPages);
  writeSection(out, 2, imports);

  const fnSec: number[] = [];
  writeUleb(fnSec, funcs.length);
  funcs.forEach((_, i) => writeUleb(fnSec, i));
  writeSection(out, 3, fnSec);

  const exported = funcs.map((f, i) => ({ f, i })).filter(({ f }) => f.exported);
  const exp: number[] = [];
  writeUleb(exp, exported.length);
  for (const { f, i } of exported) {
    writeName(exp, f.name);
    exp.push(0x00);
    writeUleb(exp, i);
  }
  writeSection(out, 7, exp);

  const code: number[] = [];
  writeUleb(code, funcs.length);
  for (const f of funcs) {
    const body = [...encodeLocals(f.locals), ...f.body, 0x0b];
    writeUleb(code, body.length);
    for (const b of body) code.push(b);
  }
  writeSection(out, 10, code);

  return new Uint8Array(out);
}
