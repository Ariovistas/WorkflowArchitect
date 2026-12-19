// Structural graph compiler (plan C07, S04 "Structured graph validation algorithm").
// Phase 1 syntax, phase 2 graph (Kahn + reachability), phase 3 structured regions,
// phase 4 dataflow. Only a model with no errors produces an IR.
import { CanonicalError } from './canonical.js';
import { declType, readVars, typeName, typeOf, type Expr, type TypeIssue } from './expr.js';
import {
  NODE_KINDS, SCHEMA_VERSION, assignmentConfig, cmp, delayConfig, humanConfig, presentationHash, semanticHash,
  type Edge, type NodeKind, type ProcessModel, type ProcessNode, type VariableDecl,
} from './model.js';

export const COMPILER_VERSION = '1.0.0';
export const LANGUAGE_VERSION = 1;

export interface Limits {
  maxNodes: number;
  maxEdges: number;
  maxDepth: number;
  maxBranches: number;
  maxVariables: number;
  maxDelayMs: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxNodes: 500,
  maxEdges: 1000,
  maxDepth: 12,
  maxBranches: 32,
  maxVariables: 100,
  maxDelayMs: 30 * 24 * 3600 * 1000,
};

export interface Diagnostic {
  code: string;
  severity: 'error' | 'warning';
  message: string;
  nodeId?: string;
  edgeId?: string;
  jsonPointer?: string;
  remediation: string;
}

export interface Branch {
  entryEdge: string;
  exitEdge: string;
  nodes: string[];
}

export interface Block {
  split: string;
  join: string;
  kind: 'xor' | 'and';
  parent: string | null;
  depth: number;
  branches: Branch[];
}

export interface CompiledIR {
  languageVersion: number;
  compilerVersion: string;
  semanticHash: string;
  presentationHash: string;
  entry: string;
  exit: string;
  variables: VariableDecl[];
  nodesById: Record<string, ProcessNode>;
  edgesById: Record<string, Edge>;
  /** edge ids; exclusive splits are in evaluation order with the default last */
  outgoingById: Record<string, string[]>;
  incomingById: Record<string, string[]>;
  topologicalOrder: string[];
  blocks: Record<string, Block>;
  readSets: Record<string, string[]>;
  writeSets: Record<string, string[]>;
}

export interface CompileResult {
  ok: boolean;
  diagnostics: Diagnostic[];
  semanticHash: string | null;
  presentationHash: string | null;
  ir: CompiledIR | null;
}

const ID_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const VAR_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const RESERVED = new Set(['true', 'false', 'null', 'and', 'or', 'not', '__proto__', 'constructor', 'prototype']);

const isSplit = (k: NodeKind) => k === 'xorSplit' || k === 'andSplit';
const isJoin = (k: NodeKind) => k === 'xorJoin' || k === 'andJoin';
const joinFor = (k: NodeKind): NodeKind => (k === 'xorSplit' ? 'xorJoin' : 'andJoin');

export function compile(model: ProcessModel, limits: Limits = DEFAULT_LIMITS): CompileResult {
  const diags: Diagnostic[] = [];
  const seen = new Set<string>();
  const add = (d: Diagnostic) => {
    const key = `${d.code}|${d.nodeId ?? ''}|${d.edgeId ?? ''}|${d.message}`;
    if (!seen.has(key)) { seen.add(key); diags.push(d); }
  };
  const err = (code: string, message: string, remediation: string, at: Partial<Diagnostic> = {}) =>
    add({ code, severity: 'error', message, remediation, ...at });
  const warn = (code: string, message: string, remediation: string, at: Partial<Diagnostic> = {}) =>
    add({ code, severity: 'warning', message, remediation, ...at });
  const done = (ir: CompiledIR | null, sem: string | null, pres: string | null): CompileResult => ({
    ok: ir !== null && !diags.some((d) => d.severity === 'error'),
    diagnostics: diags,
    semanticHash: sem,
    presentationHash: pres,
    ir: diags.some((d) => d.severity === 'error') ? null : ir,
  });

  // ------------------------------------------------------------ phase 1: syntax
  if (!model || typeof model !== 'object' || !Array.isArray(model.nodes) || !Array.isArray(model.edges)
    || !Array.isArray(model.variables) || !Array.isArray(model.lanes) || !Array.isArray(model.layout)) {
    err('invalid_shape', 'The model needs nodes, edges, variables, lanes and layout lists.', 'Export a fresh model from the designer.');
    return done(null, null, null);
  }
  if (model.schemaVersion !== SCHEMA_VERSION) {
    err('unsupported_version', `Model schema version ${String(model.schemaVersion)} is not supported (expected ${SCHEMA_VERSION}).`,
      'Re-export the model with this version of WorkflowArchitect; versions are never upgraded silently.', { jsonPointer: '/schemaVersion' });
    return done(null, null, null);
  }
  if (model.nodes.length > limits.maxNodes || model.edges.length > limits.maxEdges || model.variables.length > limits.maxVariables) {
    err('too_large', `The model has ${model.nodes.length} nodes, ${model.edges.length} edges and ${model.variables.length} variables; the limits are ${limits.maxNodes}, ${limits.maxEdges} and ${limits.maxVariables}.`,
      'Split the process into smaller processes.');
    return done(null, null, null);
  }

  let sem: string | null = null;
  let pres: string | null = null;
  try {
    sem = semanticHash(model);
    pres = presentationHash(model);
  } catch (e) {
    if (e instanceof CanonicalError) {
      err(`canonical_${e.code}`, e.message, 'Use whole numbers and plain text only.', { jsonPointer: e.pointer });
      return done(null, null, null);
    }
    throw e;
  }

  const nodes = new Map<string, ProcessNode>();
  const ids = new Set<string>();
  let fatal = false;
  model.nodes.forEach((n, i) => {
    const id = typeof n.id === 'string' ? n.id.normalize('NFC') : '';
    if (!ID_RE.test(id)) { err('invalid_id', `Node #${i} has an invalid id.`, 'Ids start with a letter and use letters, digits, _ . or -.', { jsonPointer: `/nodes/${i}/id` }); fatal = true; return; }
    if (ids.has(id)) { err('duplicate_id', `Id '${id}' is used more than once.`, 'Give every node and edge its own id.', { nodeId: id, jsonPointer: `/nodes/${i}/id` }); fatal = true; return; }
    if (!NODE_KINDS.includes(n.kind)) { err('unknown_kind', `Node '${id}' has unknown kind '${String(n.kind)}'.`, `Use one of: ${NODE_KINDS.join(', ')}.`, { nodeId: id, jsonPointer: `/nodes/${i}/kind` }); fatal = true; }
    if (typeof n.label !== 'string' || n.label.length > 200) warn('label', `Node '${id}' needs a label of at most 200 characters.`, 'Set a short label.', { nodeId: id });
    ids.add(id);
    nodes.set(id, n);
  });
  const edges = new Map<string, Edge>();
  model.edges.forEach((e, i) => {
    const id = typeof e.id === 'string' ? e.id.normalize('NFC') : '';
    if (!ID_RE.test(id)) { err('invalid_id', `Edge #${i} has an invalid id.`, 'Ids start with a letter and use letters, digits, _ . or -.', { jsonPointer: `/edges/${i}/id` }); fatal = true; return; }
    if (ids.has(id)) { err('duplicate_id', `Id '${id}' is used more than once.`, 'Give every node and edge its own id.', { edgeId: id, jsonPointer: `/edges/${i}/id` }); fatal = true; return; }
    ids.add(id);
    if (!nodes.has(e.from) || !nodes.has(e.to)) {
      err('dangling_edge', `Edge '${id}' connects a node that does not exist.`, 'Reconnect or delete the edge.', { edgeId: id, jsonPointer: `/edges/${i}` });
      fatal = true;
    }
    edges.set(id, e);
  });
  const starts = model.nodes.filter((n) => n.kind === 'start');
  const ends = model.nodes.filter((n) => n.kind === 'end');
  if (starts.length !== 1) { err('start_count', `A process needs exactly one start; this one has ${starts.length}.`, 'Keep one start node.'); fatal = true; }
  if (ends.length !== 1) { err('end_count', `A process needs exactly one end; this one has ${ends.length}.`, 'Keep one end node and merge paths before it.'); fatal = true; }

  const vars = new Map<string, VariableDecl>();
  model.variables.forEach((v, i) => {
    const at = { jsonPointer: `/variables/${i}` };
    if (!VAR_RE.test(v.name ?? '') || RESERVED.has(v.name)) { err('invalid_variable', `Variable #${i} has an invalid name.`, 'Use letters, digits and _; avoid reserved words.', at); return; }
    if (vars.has(v.name)) { err('duplicate_variable', `Variable '${v.name}' is declared twice.`, 'Remove one declaration.', at); return; }
    if (!['boolean', 'integer', 'string', 'enum'].includes(v.type)) { err('invalid_variable', `Variable '${v.name}' has unknown type '${String(v.type)}'.`, 'Use boolean, integer, string or enum.', at); return; }
    if (v.type === 'enum' && (!v.values?.length || new Set(v.values).size !== v.values.length)) {
      err('invalid_variable', `Enum '${v.name}' needs a non-empty list of distinct values.`, 'List each allowed value once.', at);
    }
    vars.set(v.name, v);
  });
  if (fatal) return done(null, sem, pres);

  const out = new Map<string, Edge[]>();
  const inc = new Map<string, Edge[]>();
  for (const id of nodes.keys()) { out.set(id, []); inc.set(id, []); }
  const pairs = new Set<string>();
  for (const e of edges.values()) {
    out.get(e.from)!.push(e);
    inc.get(e.to)!.push(e);
    if (e.from === e.to) err('self_loop', `Edge '${e.id}' loops back to its own node.`, 'Loops are not supported in this version; remove the edge.', { edgeId: e.id });
    const key = `${e.from}->${e.to}`;
    if (pairs.has(key)) err('duplicate_connection', `Two edges connect '${e.from}' to '${e.to}'.`, 'Keep one of them.', { edgeId: e.id });
    pairs.add(key);
  }
  for (const list of out.values()) list.sort((a, b) => cmp(a.id, b.id));
  for (const list of inc.values()) list.sort((a, b) => cmp(a.id, b.id));

  const want = (n: ProcessNode, ins: [number, number], outs: [number, number]) => {
    const i = inc.get(n.id)!.length, o = out.get(n.id)!.length;
    const fmt = (r: [number, number]) => (r[0] === r[1] ? `${r[0]}` : r[1] === Infinity ? `at least ${r[0]}` : `${r[0]}-${r[1]}`);
    if (i < ins[0] || i > ins[1]) err('degree', `'${n.id}' has ${i} incoming ${i === 1 ? 'edge' : 'edges'}; ${article(n.kind)} ${n.kind} needs ${fmt(ins)}.`, 'Fix the connections into this node.', { nodeId: n.id });
    if (o < outs[0] || o > outs[1]) err('degree', `'${n.id}' has ${o} outgoing ${o === 1 ? 'edge' : 'edges'}; ${article(n.kind)} ${n.kind} needs ${fmt(outs)}.`, 'Fix the connections out of this node.', { nodeId: n.id });
  };

  for (const n of nodes.values()) {
    switch (n.kind) {
      case 'start': want(n, [0, 0], [1, 1]); break;
      case 'end': want(n, [1, 1], [0, 0]); break;
      case 'human': case 'assignment': case 'delay': want(n, [1, 1], [1, 1]); break;
      case 'xorSplit': case 'andSplit': want(n, [1, 1], [2, limits.maxBranches]); break;
      case 'xorJoin': case 'andJoin': want(n, [2, limits.maxBranches], [1, 1]); break;
    }
    if (isSplit(n.kind) || isJoin(n.kind)) {
      const partner = n.pairId ? nodes.get(n.pairId) : undefined;
      const expected = isSplit(n.kind) ? joinFor(n.kind) : n.kind === 'xorJoin' ? 'xorSplit' : 'andSplit';
      if (!partner || partner.kind !== expected || partner.pairId !== n.id) {
        err('pair_mismatch', `'${n.id}' must be paired with a ${expected} that points back to it.`,
          `Set pairId on both nodes so each names the other.`, { nodeId: n.id });
      }
    }
    if (n.kind === 'human') {
      const cfg = humanConfig(n);
      if (!cfg.role || typeof cfg.role !== 'string') err('missing_role', `Task '${n.id}' has no role.`, 'Choose which role can claim this task.', { nodeId: n.id });
      const fieldVars = new Set<string>();
      for (const f of cfg.form?.fields ?? []) {
        if (!vars.has(f.variable)) err('unknown_variable', `Task '${n.id}' has a field for unknown variable '${f.variable}'.`, 'Declare the variable first.', { nodeId: n.id });
        if (fieldVars.has(f.variable)) err('duplicate_field', `Task '${n.id}' writes '${f.variable}' twice.`, 'Keep one field per variable.', { nodeId: n.id });
        fieldVars.add(f.variable);
      }
    }
    if (n.kind === 'assignment') {
      const cfg = assignmentConfig(n);
      if (!cfg.assign?.length) err('empty_assignment', `Assignment '${n.id}' assigns nothing.`, 'Add at least one assignment or remove the node.', { nodeId: n.id });
      const targets = new Set<string>();
      for (const a of cfg.assign ?? []) {
        const target = vars.get(a.target);
        if (!target) { err('unknown_variable', `Assignment '${n.id}' writes unknown variable '${a.target}'.`, 'Declare the variable first.', { nodeId: n.id }); continue; }
        if (targets.has(a.target)) err('duplicate_target', `Assignment '${n.id}' writes '${a.target}' twice.`, 'Combine into one expression.', { nodeId: n.id });
        targets.add(a.target);
        const issues: TypeIssue[] = [];
        const t = typeOf(a.expr as Expr, vars, issues);
        for (const issue of issues) err(`assign_${issue.code}`, `In '${n.id}': ${issue.message}.`, 'Fix the expression.', { nodeId: n.id });
        if (t && !assignable(declType(target), t, a.expr as Expr)) {
          err('assign_type_mismatch', `In '${n.id}': '${a.target}' is ${typeName(declType(target))} but the expression is ${typeName(t)}.`, 'Assign a value of the declared type.', { nodeId: n.id });
        }
      }
    }
    if (n.kind === 'delay') {
      const ms = delayConfig(n).durationMs;
      if (!Number.isSafeInteger(ms) || ms <= 0 || ms > limits.maxDelayMs) {
        err('invalid_delay', `Delay '${n.id}' needs a whole number of milliseconds between 1 and ${limits.maxDelayMs}.`, 'Set a finite positive delay.', { nodeId: n.id });
      }
    }
  }

  for (const e of edges.values()) {
    const from = nodes.get(e.from)!;
    if (from.kind !== 'xorSplit') {
      if (e.condition || e.isDefault || e.priority !== undefined) {
        err('guard_not_allowed', `Edge '${e.id}' has a guard or default flag, but only exclusive-split edges may.`, 'Remove the guard; parallel and sequence edges are unconditional.', { edgeId: e.id });
      }
      continue;
    }
    if (e.isDefault) {
      if (e.condition) err('default_with_guard', `Default edge '${e.id}' must not have a guard.`, 'Remove the guard or clear the default flag.', { edgeId: e.id });
      continue;
    }
    if (!e.condition) { err('missing_guard', `Edge '${e.id}' leaves exclusive split '${e.from}' without a guard.`, 'Add a guard or make it the single default edge.', { edgeId: e.id }); continue; }
    if (!Number.isSafeInteger(e.priority)) err('missing_priority', `Guarded edge '${e.id}' needs an integer priority.`, 'Set a unique priority (lower is evaluated first).', { edgeId: e.id });
    const issues: TypeIssue[] = [];
    const t = typeOf(e.condition, vars, issues);
    for (const issue of issues) err(`guard_${issue.code}`, `Guard on '${e.id}': ${issue.message}.`, 'Fix the guard expression.', { edgeId: e.id });
    if (t && t.t !== 'boolean') err('guard_not_boolean', `Guard on '${e.id}' is ${typeName(t)}, not boolean.`, 'Compare values, e.g. amount <= 5000.', { edgeId: e.id });
  }
  for (const n of nodes.values()) {
    if (n.kind !== 'xorSplit') continue;
    const list = out.get(n.id)!;
    const defaults = list.filter((e) => e.isDefault);
    if (defaults.length !== 1) err('default_count', `Exclusive split '${n.id}' has ${defaults.length} default edges; it needs exactly one.`, 'Mark one outgoing edge as the default.', { nodeId: n.id });
    const prios = list.filter((e) => !e.isDefault && e.priority !== undefined).map((e) => e.priority);
    if (new Set(prios).size !== prios.length) err('duplicate_priority', `Exclusive split '${n.id}' has guarded edges with the same priority.`, 'Give each guarded edge its own priority.', { nodeId: n.id });
  }

  const layoutIds = new Set(model.layout.map((l) => l.nodeId));
  for (const l of model.layout) if (!nodes.has(l.nodeId)) warn('layout_unknown_node', `Layout refers to unknown node '${l.nodeId}'.`, 'Remove the stale layout entry.');
  for (const n of nodes.values()) if (!layoutIds.has(n.id)) warn('layout_missing', `Node '${n.id}' has no position.`, 'Place the node on the canvas.', { nodeId: n.id });

  // ------------------------------------------------------------ phase 2: graph
  const indeg = new Map<string, number>();
  for (const id of nodes.keys()) indeg.set(id, inc.get(id)!.length);
  const ready = [...nodes.keys()].filter((id) => indeg.get(id) === 0).sort(cmp);
  const topo: string[] = [];
  while (ready.length) {
    const id = ready.shift()!;
    topo.push(id);
    for (const e of out.get(id)!) {
      const d = indeg.get(e.to)! - 1;
      indeg.set(e.to, d);
      if (d === 0) insertSorted(ready, e.to);
    }
  }
  if (topo.length !== nodes.size) {
    const stuck = [...nodes.keys()].filter((id) => !topo.includes(id)).sort(cmp);
    for (const id of stuck.slice(0, 5)) {
      err('cycle', `'${id}' is part of a cycle.`, 'Processes are acyclic in this version; remove the edge that loops back.', { nodeId: id });
    }
    return done(null, sem, pres);
  }
  const start = starts[0].id;
  const end = ends[0].id;
  const fwd = reach(start, (id) => out.get(id)!.map((e) => e.to));
  const back = reach(end, (id) => inc.get(id)!.map((e) => e.from));
  for (const id of [...nodes.keys()].sort(cmp)) {
    if (!fwd.has(id)) err('unreachable', `'${id}' cannot be reached from the start.`, 'Connect it to the flow or delete it.', { nodeId: id });
    else if (!back.has(id)) err('dead_end', `'${id}' cannot reach the end.`, 'Connect it onward toward the end.', { nodeId: id });
  }
  if (diags.some((d) => d.code === 'unreachable' || d.code === 'dead_end')) return done(null, sem, pres);

  // ------------------------------------------------------------ phase 3: structured regions
  const blocks = new Map<string, Block>();
  const failed = new Set<string>();
  const stepLimit = nodes.size + edges.size + 1;

  type Walk = { exitEdge: Edge; members: string[] } | null;
  const walk = (entry: Edge, closer: string, owner: string | null, depth: number): Walk => {
    let edge = entry;
    const members: string[] = [];
    for (let steps = 0; steps <= stepLimit; steps++) {
      const cur = nodes.get(edge.to)!;
      if (cur.id === closer) return { exitEdge: edge, members };
      if (isJoin(cur.kind)) {
        if (owner === null) {
          err('join_without_split', `Edge '${edge.id}' reaches join '${cur.id}' outside of any block.`, 'Every join must close the split it is paired with.', { edgeId: edge.id, nodeId: cur.id });
        } else {
          err('cross_branch_edge', `Edge '${edge.id}' leaves a branch of '${owner}' and enters '${cur.id}', which does not close that block.`,
            `Route this branch to '${closer}' instead, so every branch of '${owner}' ends at its own join.`, { edgeId: edge.id, nodeId: cur.id });
        }
        return null;
      }
      if (cur.kind === 'end') {
        err('branch_escapes_block', `Edge '${edge.id}' leaves a branch of '${owner}' straight to the end.`, `Route the branch to '${closer}' first.`, { edgeId: edge.id });
        return null;
      }
      if (isSplit(cur.kind)) {
        const child = block(cur.id, owner, depth + 1);
        if (!child) return null;
        members.push(cur.id, ...child.branches.flatMap((b) => b.nodes), child.join);
        const next = out.get(child.join)!;
        if (next.length !== 1) return null;
        edge = next[0];
        continue;
      }
      members.push(cur.id);
      const next = out.get(cur.id)!;
      if (next.length !== 1) return null; // already reported as a degree error
      edge = next[0];
    }
    err('walk_limit', 'The structure walk exceeded its step limit.', 'Simplify the process.');
    return null;
  };

  const block = (splitId: string, parent: string | null, depth: number): Block | null => {
    if (blocks.has(splitId)) return blocks.get(splitId)!;
    if (failed.has(splitId)) return null;
    const split = nodes.get(splitId)!;
    if (depth > limits.maxDepth) {
      err('nesting_too_deep', `'${splitId}' is nested ${depth} levels deep; the limit is ${limits.maxDepth}.`, 'Flatten the process.', { nodeId: splitId });
      failed.add(splitId);
      return null;
    }
    const join = split.pairId ? nodes.get(split.pairId) : undefined;
    if (!join || join.kind !== joinFor(split.kind)) { failed.add(splitId); return null; }
    const branches: Branch[] = [];
    let ok = true;
    for (const e of out.get(splitId)!) {
      const w = walk(e, join.id, splitId, depth);
      if (!w) { ok = false; continue; }
      branches.push({ entryEdge: e.id, exitEdge: w.exitEdge.id, nodes: w.members });
    }
    if (!ok) { failed.add(splitId); return null; }
    const exits = new Set(branches.map((b) => b.exitEdge));
    for (const e of inc.get(join.id)!) {
      if (!exits.has(e.id)) {
        err('cross_branch_edge', `Edge '${e.id}' enters '${join.id}' from outside the block opened by '${splitId}'.`,
          `Only branches of '${splitId}' may end at '${join.id}'.`, { edgeId: e.id, nodeId: join.id });
        ok = false;
      }
    }
    if (!ok) { failed.add(splitId); return null; }
    const b: Block = { split: splitId, join: join.id, kind: split.kind === 'xorSplit' ? 'xor' : 'and', parent, depth, branches };
    blocks.set(splitId, b);
    return b;
  };

  const startEdge = out.get(start)![0];
  if (startEdge) walk(startEdge, end, null, 0);
  if (diags.some((d) => d.severity === 'error')) return done(null, sem, pres);

  // ------------------------------------------------------------ phase 4: dataflow
  const readSets: Record<string, string[]> = {};
  const writeSets: Record<string, string[]> = {};
  for (const n of nodes.values()) {
    const r = new Set<string>(), w = new Set<string>();
    if (n.kind === 'human') for (const f of humanConfig(n).form.fields) w.add(f.variable);
    if (n.kind === 'assignment') for (const a of assignmentConfig(n).assign) { w.add(a.target); readVars(a.expr as Expr, r); }
    if (n.kind === 'xorSplit') for (const e of out.get(n.id)!) if (e.condition) readVars(e.condition, r);
    readSets[n.id] = [...r].sort(cmp);
    writeSets[n.id] = [...w].sort(cmp);
  }

  type Flow = { defined: Set<string>; reads: Set<string>; writes: Set<string> };
  const flow = (entry: Edge, closer: string, definedIn: Set<string>): Flow => {
    const defined = new Set(definedIn);
    const reads = new Set<string>(), writes = new Set<string>();
    let edge = entry;
    for (let steps = 0; steps <= stepLimit && edge.to !== closer; steps++) {
      const n = nodes.get(edge.to)!;
      const requireDefined = (names: string[], what: string) => {
        for (const v of names) {
          reads.add(v);
          if (!defined.has(v)) {
            err('possibly_unassigned', `${what} '${n.id}' reads '${v}', which may not have a value on every path here.`,
              `Assign '${v}' on every incoming path (or make its form field required), or start instances with it as input.`, { nodeId: n.id });
          }
        }
      };
      if (n.kind === 'human') {
        for (const f of humanConfig(n).form.fields) { writes.add(f.variable); if (f.required) defined.add(f.variable); }
      } else if (n.kind === 'assignment') {
        requireDefined(readSets[n.id], 'Assignment');
        for (const v of writeSets[n.id]) { writes.add(v); defined.add(v); }
      } else if (isSplit(n.kind)) {
        if (n.kind === 'xorSplit') requireDefined(readSets[n.id], 'Exclusive split');
        const b = blocks.get(n.id)!;
        const results = b.branches.map((br) => flow(edges.get(br.entryEdge)!, b.join, defined));
        for (const r of results) { r.reads.forEach((v) => reads.add(v)); r.writes.forEach((v) => writes.add(v)); }
        if (b.kind === 'and') {
          for (let i = 0; i < results.length; i++) {
            for (let j = i + 1; j < results.length; j++) {
              const ww = intersect(results[i].writes, results[j].writes);
              if (ww.length) err('parallel_write_conflict', `Parallel branches ${i + 1} and ${j + 1} of '${n.id}' both write ${ww.join(', ')}.`,
                'Let each parallel branch write its own variables.', { nodeId: n.id });
              const rw = [...intersect(results[i].writes, results[j].reads), ...intersect(results[j].writes, results[i].reads)];
              if (rw.length) err('parallel_read_write_conflict', `In '${n.id}', one parallel branch reads ${[...new Set(rw)].join(', ')} while another writes it.`,
                'Move the read after the join, or give the branches separate variables.', { nodeId: n.id });
            }
          }
          defined.clear();
          for (const r of results) r.defined.forEach((v) => defined.add(v));
        } else {
          const inter = results.reduce<Set<string> | null>((acc, r) => (acc ? new Set(intersect(acc, r.defined)) : new Set(r.defined)), null) ?? new Set();
          defined.clear();
          inter.forEach((v) => defined.add(v));
        }
        edge = out.get(b.join)![0];
        continue;
      }
      edge = out.get(n.id)![0];
    }
    return { defined, reads, writes };
  };
  const inputs = new Set(model.variables.filter((v) => v.input).map((v) => v.name));
  flow(startEdge, end, inputs);
  if (diags.some((d) => d.severity === 'error')) return done(null, sem, pres);

  // ------------------------------------------------------------ IR
  const outgoingById: Record<string, string[]> = {};
  const incomingById: Record<string, string[]> = {};
  for (const [id, list] of out) {
    const node = nodes.get(id)!;
    const ordered = node.kind === 'xorSplit'
      ? [...list.filter((e) => !e.isDefault).sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0)), ...list.filter((e) => e.isDefault)]
      : list;
    outgoingById[id] = ordered.map((e) => e.id);
    incomingById[id] = inc.get(id)!.map((e) => e.id);
  }
  const ir: CompiledIR = {
    languageVersion: LANGUAGE_VERSION,
    compilerVersion: COMPILER_VERSION,
    semanticHash: sem!,
    presentationHash: pres!,
    entry: start,
    exit: end,
    variables: [...model.variables],
    nodesById: Object.fromEntries(nodes),
    edgesById: Object.fromEntries(edges),
    outgoingById,
    incomingById,
    topologicalOrder: topo,
    blocks: Object.fromEntries(blocks),
    readSets,
    writeSets,
  };
  return done(ir, sem, pres);
}

function assignable(target: ReturnType<typeof declType>, value: ReturnType<typeof declType> | { t: 'null' }, expr: Expr): boolean {
  if (target.t === 'enum') {
    if (value.t === 'enum') return value.values.join('|') === target.values.join('|');
    return value.t === 'string' && expr.k === 'lit' && target.values.includes(String(expr.value));
  }
  return target.t === value.t;
}

const article = (word: string) => (/^[aeiou]/i.test(word) ? 'an' : 'a');

function insertSorted(list: string[], id: string): void {
  let i = 0;
  while (i < list.length && list[i] < id) i++;
  list.splice(i, 0, id);
}

function reach(from: string, next: (id: string) => string[]): Set<string> {
  const seen = new Set<string>([from]);
  const stack = [from];
  while (stack.length) {
    for (const n of next(stack.pop()!)) if (!seen.has(n)) { seen.add(n); stack.push(n); }
  }
  return seen;
}

function intersect(a: Set<string>, b: Set<string>): string[] {
  return [...a].filter((x) => b.has(x)).sort(cmp);
}
