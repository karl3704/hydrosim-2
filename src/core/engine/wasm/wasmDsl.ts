import { F32, F64, I32, I64, writeF64, writeSleb, writeUleb, type ValType, type WasmFunctionDef } from './wasmBinary';

/**
 * Tiny typed expression/statement DSL that emits WebAssembly bytecode.
 * Kernels written with it read like the TypeScript reference code, which keeps the operation order
 * (and therefore the IEEE-754 rounding sequence) visibly identical to `CpuTsBackend`.
 * Every f64 op here is a single correctly-rounded IEEE-754 operation, exactly like V8's JS doubles.
 */

export interface EmitCtx {
  readonly out: number[];
  readonly labels: string[];
}
export interface Expr {
  readonly t: ValType;
  emit(c: EmitCtx): void;
}
export type Stmt = (c: EmitCtx) => void;
export interface Local {
  readonly idx: number;
  readonly t: ValType;
}

const op = (t: ValType, emit: (c: EmitCtx) => void): Expr => ({ t, emit });

export const get = (l: Local): Expr => op(l.t, (c) => { c.out.push(0x20); writeUleb(c.out, l.idx); });
export const set = (l: Local, e: Expr): Stmt => (c) => {
  if (e.t !== l.t) throw new TypeError('wasm set: type mismatch');
  e.emit(c); c.out.push(0x21); writeUleb(c.out, l.idx);
};
export const f64 = (v: number): Expr => op(F64, (c) => { c.out.push(0x44); writeF64(c.out, v); });
export const i32 = (v: number): Expr => op(I32, (c) => { c.out.push(0x41); writeSleb(c.out, v | 0); });
export const i64 = (v: bigint): Expr => op(I64, (c) => { c.out.push(0x42); writeSleb(c.out, BigInt.asIntN(64, v)); });

function bin(codes: Partial<Record<ValType, number>>, resultType?: ValType) {
  return (a: Expr, b: Expr): Expr => {
    if (a.t !== b.t) throw new TypeError('wasm binary op: operand type mismatch');
    const code = codes[a.t];
    if (code === undefined) throw new TypeError('wasm binary op: unsupported operand type');
    return op(resultType ?? a.t, (c) => { a.emit(c); b.emit(c); c.out.push(code); });
  };
}
function un(code: number, t: ValType, inT: ValType) {
  return (a: Expr): Expr => {
    if (a.t !== inT) throw new TypeError('wasm unary op: operand type mismatch');
    return op(t, (c) => { a.emit(c); c.out.push(code); });
  };
}

export const add = bin({ [I32]: 0x6a, [I64]: 0x7c, [F64]: 0xa0 });
export const sub = bin({ [I32]: 0x6b, [I64]: 0x7d, [F64]: 0xa1 });
export const mul = bin({ [I32]: 0x6c, [I64]: 0x7e, [F64]: 0xa2 });
export const div = bin({ [F64]: 0xa3 });
export const divU = bin({ [I32]: 0x6e });
export const fmin = bin({ [F64]: 0xa4 });
export const fmax = bin({ [F64]: 0xa5 });
export const and = bin({ [I32]: 0x71, [I64]: 0x83 });
export const or = bin({ [I32]: 0x72, [I64]: 0x84 });
export const xor = bin({ [I32]: 0x73 });
export const shl = bin({ [I32]: 0x74, [I64]: 0x86 });
export const shrU = bin({ [I32]: 0x76, [I64]: 0x88 });
export const eq = bin({ [I32]: 0x46, [F64]: 0x61 }, I32);
export const ne = bin({ [I32]: 0x47, [F64]: 0x62 }, I32);
export const lt = bin({ [I32]: 0x48, [F64]: 0x63 }, I32);
export const gt = bin({ [I32]: 0x4a, [F64]: 0x64 }, I32);
export const le = bin({ [I32]: 0x4c, [F64]: 0x65 }, I32);
export const ge = bin({ [I32]: 0x4e, [F64]: 0x66 }, I32);
export const ltU = bin({ [I32]: 0x49 }, I32);
export const geU = bin({ [I32]: 0x4f }, I32);
export const sqrt = un(0x9f, F64, F64);
export const neg = un(0x9a, F64, F64);
export const fabs = un(0x99, F64, F64);
export const eqz = un(0x45, I32, I32);
export const wrapI64 = un(0xa7, I32, I64);
export const extendI32U = un(0xad, I64, I32);
export const bitsOfF64 = un(0xbd, I64, F64);
export const f64OfBits = un(0xbf, F64, I64);
/** Math.fround: f64 -> nearest-even f32 -> f64. */
export const fround = (a: Expr): Expr => op(F64, (c) => { a.emit(c); c.out.push(0xb6, 0xbb); });

/** Byte address of element `idx` (4-byte elements) in the array starting at byte offset `base`. */
const addr4 = (base: Expr, idx: Expr): Expr => add(base, shl(idx, i32(2)));
/** Float32Array element read, promoted to f64 exactly like a JS typed-array load. */
export const loadF32 = (base: Expr, idx: Expr): Expr =>
  op(F64, (c) => { addr4(base, idx).emit(c); c.out.push(0x2a, 0x02, 0x00, 0xbb); });
/** Float32Array element write: f64 rounded to nearest-even f32, exactly like a JS typed-array store. */
export const storeF32 = (base: Expr, idx: Expr, v: Expr): Stmt => (c) => {
  if (v.t !== F64) throw new TypeError('storeF32 expects f64 value');
  addr4(base, idx).emit(c); v.emit(c); c.out.push(0xb6, 0x38, 0x02, 0x00);
};
/** Float64Array element read (8-byte elements), e.g. a constant table copied into linear memory. */
export const loadF64 = (base: Expr, idx: Expr): Expr =>
  op(F64, (c) => { add(base, shl(idx, i32(3))).emit(c); c.out.push(0x2b, 0x03, 0x00); });
export const loadU8 = (base: Expr, idx: Expr): Expr =>
  op(I32, (c) => { add(base, idx).emit(c); c.out.push(0x2d, 0x00, 0x00); });
export const storeF64At = (address: Expr, v: Expr): Stmt => (c) => {
  address.emit(c); v.emit(c); c.out.push(0x39, 0x03, 0x00);
};
/** Float64Array element write (8-byte elements). */
export const storeF64 = (base: Expr, idx: Expr, v: Expr): Stmt => storeF64At(add(base, shl(idx, i32(3))), v);
/** Uint8Array element write (low 8 bits of an i32). */
export const storeU8 = (base: Expr, idx: Expr, v: Expr): Stmt => (c) => {
  add(base, idx).emit(c); v.emit(c); c.out.push(0x3a, 0x00, 0x00);
};
/** Bulk-memory `memory.fill(dst, value, len)`. */
export const memFill = (dst: Expr, value: Expr, len: Expr): Stmt => (c) => {
  dst.emit(c); value.emit(c); len.emit(c); c.out.push(0xfc, 0x0b, 0x00);
};

export const call = (fnIndex: number, t: ValType, args: readonly Expr[]): Expr =>
  op(t, (c) => { for (const a of args) a.emit(c); c.out.push(0x10); writeUleb(c.out, fnIndex); });
/** Call of a function without results, as a statement. */
export const callVoid = (fnIndex: number, args: readonly Expr[]): Stmt => (c) => {
  for (const a of args) a.emit(c); c.out.push(0x10); writeUleb(c.out, fnIndex);
};
/** Evaluates `e` and discards its value. */
export const drop = (e: Expr): Stmt => (c) => { e.emit(c); c.out.push(0x1a); };

function pushLabel(c: EmitCtx, label: string): void { c.labels.push(label); }
function popLabel(c: EmitCtx): void { c.labels.pop(); }
function depthOf(c: EmitCtx, label: string): number {
  const at = c.labels.lastIndexOf(label);
  if (at < 0) throw new Error(`wasm branch: unknown label ${label}`);
  return c.labels.length - 1 - at;
}
const emitAll = (c: EmitCtx, body: readonly Stmt[]): void => { for (const s of body) s(c); };

/** `cond ? a : b` with lazy evaluation of the taken branch only (typed `if` block). */
export const ifExpr = (cond: Expr, a: Expr, b: Expr): Expr => {
  if (a.t !== b.t) throw new TypeError('ifExpr: branch type mismatch');
  return op(a.t, (c) => {
    cond.emit(c); c.out.push(0x04, a.t); pushLabel(c, '');
    a.emit(c); c.out.push(0x05); b.emit(c); c.out.push(0x0b); popLabel(c);
  });
};
export const ifThen = (cond: Expr, then: readonly Stmt[], otherwise?: readonly Stmt[]): Stmt => (c) => {
  cond.emit(c); c.out.push(0x04, 0x40); pushLabel(c, '');
  emitAll(c, then);
  if (otherwise && otherwise.length > 0) { c.out.push(0x05); emitAll(c, otherwise); }
  c.out.push(0x0b); popLabel(c);
};
export const ret = (e: Expr): Stmt => (c) => { e.emit(c); c.out.push(0x0f); };

/** `for (i = start; i < end; i++) { body }` with `cont(label)` acting like `continue` (signed i32 compare). */
export const forRange = (i: Local, start: Expr, end: Expr, body: readonly Stmt[], label = ''): Stmt => (c) => {
  set(i, start)(c);
  c.out.push(0x02, 0x40); pushLabel(c, `${label}:exit`);
  c.out.push(0x03, 0x40); pushLabel(c, `${label}:top`);
  ge(get(i), end).emit(c); c.out.push(0x0d); writeUleb(c.out, depthOf(c, `${label}:exit`));
  c.out.push(0x02, 0x40); pushLabel(c, `${label}:cont`);
  emitAll(c, body);
  c.out.push(0x0b); popLabel(c);
  set(i, add(get(i), i32(1)))(c);
  c.out.push(0x0c); writeUleb(c.out, depthOf(c, `${label}:top`));
  c.out.push(0x0b); popLabel(c);
  c.out.push(0x0b); popLabel(c);
};
export const cont = (label = ''): Stmt => (c) => { c.out.push(0x0c); writeUleb(c.out, depthOf(c, `${label}:cont`)); };

/** Builds one function: named params, typed locals, statement body. */
export class WasmFnBuilder {
  private readonly params: ValType[] = [];
  private readonly locals: ValType[] = [];
  private readonly byName = new Map<string, Local>();

  constructor(private readonly name: string, private readonly results: readonly ValType[], private readonly exported = true) {}

  param(name: string, t: ValType): Local {
    if (this.locals.length > 0) throw new Error('declare params before locals');
    return this.declare(name, t, this.params);
  }
  local(name: string, t: ValType): Local { return this.declare(name, t, this.locals); }

  private declare(name: string, t: ValType, list: ValType[]): Local {
    if (this.byName.has(name)) throw new Error(`duplicate wasm local ${name}`);
    list.push(t);
    const l = { idx: this.params.length + this.locals.length - 1, t };
    this.byName.set(name, l);
    return l;
  }

  build(body: readonly Stmt[]): WasmFunctionDef {
    const ctx: EmitCtx = { out: [], labels: [] };
    emitAll(ctx, body);
    if (ctx.labels.length !== 0) throw new Error('unbalanced wasm labels');
    return { name: this.name, params: this.params, results: this.results, locals: this.locals, body: ctx.out, exported: this.exported };
  }
}

export { F32, F64, I32, I64 };
