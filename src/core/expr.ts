// Guard and assignment language (plan C06). A bounded AST: no eval, no Function, no templates.
//   literal | variable | eq ne lt le gt ge | and or not | add sub mul div (safe integers)
import type { VariableDecl } from './model.js';

export type BinOp = 'eq' | 'ne' | 'lt' | 'le' | 'gt' | 'ge' | 'and' | 'or' | 'add' | 'sub' | 'mul' | 'div';
export type Value = boolean | number | string | null;

export type Expr =
  | { k: 'lit'; value: Value }
  | { k: 'var'; name: string }
  | { k: 'bin'; op: BinOp; left: Expr; right: Expr }
  | { k: 'not'; arg: Expr };

export const MAX_OPS = 256;
export const MAX_DEPTH = 32;
const MAX_TEXT = 1000;

export class ExprSyntaxError extends Error {
  constructor(message: string, public readonly position: number) {
    super(message);
  }
}

// ---------------------------------------------------------------- parsing

type Tok = { t: 'num' | 'str' | 'id' | 'op' | 'eof'; v: string; pos: number };

function tokenize(text: string): Tok[] {
  if (text.length > MAX_TEXT) throw new ExprSyntaxError(`expression longer than ${MAX_TEXT} characters`, 0);
  const out: Tok[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (/\s/.test(c)) { i++; continue; }
    if (/[0-9]/.test(c)) {
      let j = i;
      while (j < text.length && /[0-9_]/.test(text[j])) j++;
      out.push({ t: 'num', v: text.slice(i, j).replace(/_/g, ''), pos: i });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i;
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) j++;
      out.push({ t: 'id', v: text.slice(i, j), pos: i });
      i = j;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      let s = '';
      while (j < text.length && text[j] !== c) {
        if (text[j] === '\\' && j + 1 < text.length) { s += text[j + 1]; j += 2; continue; }
        s += text[j++];
      }
      if (j >= text.length) throw new ExprSyntaxError('unterminated string', i);
      out.push({ t: 'str', v: s, pos: i });
      i = j + 1;
      continue;
    }
    const two = text.slice(i, i + 2);
    if (['==', '!=', '<=', '>=', '&&', '||'].includes(two)) { out.push({ t: 'op', v: two, pos: i }); i += 2; continue; }
    if ('<>()+-*/!'.includes(c)) { out.push({ t: 'op', v: c, pos: i }); i++; continue; }
    throw new ExprSyntaxError(`unexpected character '${c}'`, i);
  }
  out.push({ t: 'eof', v: '', pos: text.length });
  return out;
}

/** Parse the text form, e.g. `amount <= 5000 and approval == "approved"`. */
export function parseExpr(text: string): Expr {
  const toks = tokenize(text);
  let p = 0;
  let depth = 0;
  const peek = () => toks[p];
  const isWord = (w: string) => peek().t === 'id' && peek().v === w;
  const isOp = (o: string) => peek().t === 'op' && peek().v === o;
  const enter = () => {
    if (++depth > MAX_DEPTH) throw new ExprSyntaxError('expression nests too deeply', peek().pos);
  };

  const orExpr = (): Expr => {
    enter();
    let left = andExpr();
    while (isWord('or') || isOp('||')) { p++; left = { k: 'bin', op: 'or', left, right: andExpr() }; }
    depth--;
    return left;
  };
  const andExpr = (): Expr => {
    let left = notExpr();
    while (isWord('and') || isOp('&&')) { p++; left = { k: 'bin', op: 'and', left, right: notExpr() }; }
    return left;
  };
  const notExpr = (): Expr => {
    if (isWord('not') || isOp('!')) { p++; enter(); const arg = notExpr(); depth--; return { k: 'not', arg }; }
    return cmpExpr();
  };
  const CMP: Record<string, BinOp> = { '==': 'eq', '!=': 'ne', '<': 'lt', '<=': 'le', '>': 'gt', '>=': 'ge' };
  const cmpExpr = (): Expr => {
    const left = addExpr();
    if (peek().t === 'op' && CMP[peek().v]) {
      const op = CMP[toks[p++].v];
      return { k: 'bin', op, left, right: addExpr() };
    }
    return left;
  };
  const addExpr = (): Expr => {
    let left = mulExpr();
    while (isOp('+') || isOp('-')) {
      const op: BinOp = toks[p++].v === '+' ? 'add' : 'sub';
      left = { k: 'bin', op, left, right: mulExpr() };
    }
    return left;
  };
  const mulExpr = (): Expr => {
    let left = primary();
    while (isOp('*') || isOp('/')) {
      const op: BinOp = toks[p++].v === '*' ? 'mul' : 'div';
      left = { k: 'bin', op, left, right: primary() };
    }
    return left;
  };
  const primary = (): Expr => {
    const tok = peek();
    if (tok.t === 'num') {
      p++;
      const n = Number(tok.v);
      if (!Number.isSafeInteger(n)) throw new ExprSyntaxError('integer literal is outside the safe range', tok.pos);
      return { k: 'lit', value: n };
    }
    if (tok.t === 'op' && tok.v === '-' && toks[p + 1]?.t === 'num') {
      p += 2;
      const n = -Number(toks[p - 1].v);
      if (!Number.isSafeInteger(n)) throw new ExprSyntaxError('integer literal is outside the safe range', tok.pos);
      return { k: 'lit', value: n };
    }
    if (tok.t === 'str') { p++; return { k: 'lit', value: tok.v.normalize('NFC') }; }
    if (tok.t === 'id') {
      p++;
      if (tok.v === 'true') return { k: 'lit', value: true };
      if (tok.v === 'false') return { k: 'lit', value: false };
      if (tok.v === 'null') return { k: 'lit', value: null };
      if (['and', 'or', 'not'].includes(tok.v)) throw new ExprSyntaxError(`unexpected '${tok.v}'`, tok.pos);
      return { k: 'var', name: tok.v };
    }
    if (tok.t === 'op' && tok.v === '(') {
      p++;
      const inner = orExpr();
      if (!isOp(')')) throw new ExprSyntaxError("expected ')'", peek().pos);
      p++;
      return inner;
    }
    throw new ExprSyntaxError(tok.t === 'eof' ? 'unexpected end of expression' : `unexpected '${tok.v}'`, tok.pos);
  };

  const result = orExpr();
  if (peek().t !== 'eof') throw new ExprSyntaxError(`unexpected '${peek().v}'`, peek().pos);
  if (countOps(result) > MAX_OPS) throw new ExprSyntaxError(`expression has more than ${MAX_OPS} operations`, 0);
  return result;
}

const SYM: Record<BinOp, string> = {
  eq: '==', ne: '!=', lt: '<', le: '<=', gt: '>', ge: '>=', and: 'and', or: 'or', add: '+', sub: '-', mul: '*', div: '/',
};
const PREC: Record<BinOp, number> = { or: 1, and: 2, eq: 4, ne: 4, lt: 4, le: 4, gt: 4, ge: 4, add: 5, sub: 5, mul: 6, div: 6 };

/** Text form for editors and BPMN export; parseExpr(formatExpr(e)) is structurally equal to e. */
export function formatExpr(e: Expr, parentPrec = 0): string {
  switch (e.k) {
    case 'lit':
      return typeof e.value === 'string' ? JSON.stringify(e.value) : String(e.value);
    case 'var':
      return e.name;
    case 'not': {
      const text = 'not ' + formatExpr(e.arg, 3);
      return parentPrec > 3 ? `(${text})` : text;
    }
    case 'bin': {
      const prec = PREC[e.op];
      // comparisons do not chain, so both sides of a comparison bind tighter
      const leftPrec = prec === 4 ? prec + 1 : prec;
      const text = `${formatExpr(e.left, leftPrec)} ${SYM[e.op]} ${formatExpr(e.right, prec + 1)}`;
      return prec < parentPrec ? `(${text})` : text;
    }
  }
}

export function countOps(e: Expr): number {
  let n = 0;
  const stack: Expr[] = [e];
  while (stack.length) {
    const x = stack.pop()!;
    n++;
    if (x.k === 'bin') stack.push(x.left, x.right);
    else if (x.k === 'not') stack.push(x.arg);
  }
  return n;
}

export function exprDepth(e: Expr): number {
  let max = 0;
  const stack: [Expr, number][] = [[e, 1]];
  while (stack.length) {
    const [x, d] = stack.pop()!;
    if (d > max) max = d;
    if (x.k === 'bin') stack.push([x.left, d + 1], [x.right, d + 1]);
    else if (x.k === 'not') stack.push([x.arg, d + 1]);
  }
  return max;
}

export function readVars(e: Expr, into = new Set<string>()): Set<string> {
  const stack: Expr[] = [e];
  while (stack.length) {
    const x = stack.pop()!;
    if (x.k === 'var') into.add(x.name);
    else if (x.k === 'bin') stack.push(x.left, x.right);
    else if (x.k === 'not') stack.push(x.arg);
  }
  return into;
}

// ---------------------------------------------------------------- typing

export type ExprType =
  | { t: 'boolean' }
  | { t: 'integer' }
  | { t: 'string' }
  | { t: 'enum'; values: string[] }
  | { t: 'null' };

export interface TypeIssue {
  code: string;
  message: string;
}

export function declType(v: VariableDecl): ExprType {
  return v.type === 'enum' ? { t: 'enum', values: v.values ?? [] } : { t: v.type };
}

export function typeName(t: ExprType): string {
  return t.t === 'enum' ? `enum(${t.values.join('|')})` : t.t;
}

/** Static check. Comparisons between incompatible types are invalid; no implicit truthiness. */
export function typeOf(e: Expr, vars: Map<string, VariableDecl>, issues: TypeIssue[]): ExprType | null {
  if (countOps(e) > MAX_OPS) { issues.push({ code: 'expr_too_large', message: `more than ${MAX_OPS} operations` }); return null; }
  if (exprDepth(e) > MAX_DEPTH) { issues.push({ code: 'expr_too_deep', message: `deeper than ${MAX_DEPTH}` }); return null; }
  const go = (x: Expr): ExprType | null => {
    switch (x.k) {
      case 'lit':
        if (x.value === null) return { t: 'null' };
        if (typeof x.value === 'boolean') return { t: 'boolean' };
        if (typeof x.value === 'number') {
          if (!Number.isSafeInteger(x.value)) { issues.push({ code: 'unsafe_integer', message: 'literal is not a safe integer' }); return null; }
          return { t: 'integer' };
        }
        return { t: 'string' };
      case 'var': {
        const d = vars.get(x.name);
        if (!d) { issues.push({ code: 'unknown_variable', message: `unknown variable '${x.name}'` }); return null; }
        return declType(d);
      }
      case 'not': {
        const a = go(x.arg);
        if (a && a.t !== 'boolean') { issues.push({ code: 'type_mismatch', message: `'not' needs a boolean, got ${typeName(a)}` }); return null; }
        return a ? { t: 'boolean' } : null;
      }
      case 'bin': {
        const l = go(x.left), r = go(x.right);
        if (!l || !r) return null;
        if (x.op === 'and' || x.op === 'or') {
          if (l.t !== 'boolean' || r.t !== 'boolean') {
            issues.push({ code: 'type_mismatch', message: `'${x.op}' needs booleans, got ${typeName(l)} and ${typeName(r)}` });
            return null;
          }
          return { t: 'boolean' };
        }
        if (x.op === 'eq' || x.op === 'ne') {
          if (!comparable(l, r, x)) {
            issues.push({ code: 'type_mismatch', message: `cannot compare ${typeName(l)} with ${typeName(r)}` });
            return null;
          }
          return { t: 'boolean' };
        }
        if (l.t !== 'integer' || r.t !== 'integer') {
          issues.push({ code: 'type_mismatch', message: `'${SYM[x.op]}' needs integers, got ${typeName(l)} and ${typeName(r)}` });
          return null;
        }
        return ['lt', 'le', 'gt', 'ge'].includes(x.op) ? { t: 'boolean' } : { t: 'integer' };
      }
    }
  };
  return go(e);
}

function comparable(l: ExprType, r: ExprType, x: Extract<Expr, { k: 'bin' }>): boolean {
  if (l.t === 'null' || r.t === 'null') return true;
  if (l.t === 'enum' && r.t === 'string') return x.right.k !== 'lit' || l.values.includes(String(x.right.value));
  if (r.t === 'enum' && l.t === 'string') return x.left.k !== 'lit' || r.values.includes(String(x.left.value));
  if (l.t === 'enum' && r.t === 'enum') return l.values.join('|') === r.values.join('|');
  return l.t === r.t;
}

// ---------------------------------------------------------------- evaluation

export type EvalResult = { ok: true; value: Value } | { ok: false; code: string; message: string };

class EvalFailure extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
  }
}

/** Walks at most MAX_OPS nodes. Short-circuits and/or so unused operands are not read. */
export function evaluate(e: Expr, data: Readonly<Record<string, Value | undefined>>): EvalResult {
  let budget = MAX_OPS;
  const go = (x: Expr, depth: number): Value => {
    if (--budget < 0) throw new EvalFailure('op_budget_exceeded', `more than ${MAX_OPS} operations`);
    if (depth > MAX_DEPTH) throw new EvalFailure('expr_too_deep', `deeper than ${MAX_DEPTH}`);
    switch (x.k) {
      case 'lit':
        return x.value;
      case 'var': {
        if (!Object.prototype.hasOwnProperty.call(data, x.name) || data[x.name] === undefined) {
          throw new EvalFailure('missing_value', `variable '${x.name}' has no value`);
        }
        return data[x.name] as Value;
      }
      case 'not': {
        const v = go(x.arg, depth + 1);
        if (typeof v !== 'boolean') throw new EvalFailure('type_error', "'not' needs a boolean");
        return !v;
      }
      case 'bin': {
        if (x.op === 'and' || x.op === 'or') {
          const l = go(x.left, depth + 1);
          if (typeof l !== 'boolean') throw new EvalFailure('type_error', `'${x.op}' needs booleans`);
          if (x.op === 'and' && !l) return false;
          if (x.op === 'or' && l) return true;
          const r = go(x.right, depth + 1);
          if (typeof r !== 'boolean') throw new EvalFailure('type_error', `'${x.op}' needs booleans`);
          return r;
        }
        const l = go(x.left, depth + 1);
        const r = go(x.right, depth + 1);
        if (x.op === 'eq') return l === r;
        if (x.op === 'ne') return l !== r;
        if (typeof l !== 'number' || typeof r !== 'number') throw new EvalFailure('type_error', `'${SYM[x.op]}' needs integers`);
        switch (x.op) {
          case 'lt': return l < r;
          case 'le': return l <= r;
          case 'gt': return l > r;
          case 'ge': return l >= r;
          case 'add': return safe(l + r);
          case 'sub': return safe(l - r);
          case 'mul': return safe(l * r);
          case 'div':
            if (r === 0) throw new EvalFailure('division_by_zero', 'division by zero');
            if (l % r !== 0) throw new EvalFailure('inexact_division', `${l} / ${r} is not a whole number`);
            return safe(l / r);
        }
      }
    }
    throw new EvalFailure('unknown_node', 'unknown expression node');
  };
  try {
    return { ok: true, value: go(e, 1) };
  } catch (err) {
    if (err instanceof EvalFailure) return { ok: false, code: err.code, message: err.message };
    throw err;
  }
}

function safe(n: number): number {
  if (!Number.isSafeInteger(n)) throw new EvalFailure('unsafe_integer', 'result is outside the safe integer range');
  return n === 0 ? 0 : n;
}

/** Checks one runtime value against its declaration. Returns an error message or null. */
export function checkValue(v: VariableDecl, value: unknown): string | null {
  if (value === null || value === undefined) return `${v.name} needs a value`;
  switch (v.type) {
    case 'boolean':
      return typeof value === 'boolean' ? null : `${v.name} must be true or false`;
    case 'integer':
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) return `${v.name} must be a whole number`;
      if (v.min !== undefined && value < v.min) return `${v.name} must be at least ${v.min}`;
      if (v.max !== undefined && value > v.max) return `${v.name} must be at most ${v.max}`;
      return null;
    case 'string':
      if (typeof value !== 'string') return `${v.name} must be text`;
      return value.length > (v.maxLength ?? 200) ? `${v.name} is longer than ${v.maxLength ?? 200} characters` : null;
    case 'enum':
      return typeof value === 'string' && (v.values ?? []).includes(value) ? null : `${v.name} must be one of ${(v.values ?? []).join(', ')}`;
  }
}
