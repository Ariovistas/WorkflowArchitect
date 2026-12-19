// Restricted BPMN 2.0 import (plan C08, S04 "BPMN subset mapping and import safety").
// Supported: none start/end events, userTask, task (with WorkflowArchitect metadata),
// exclusive and parallel gateways, sequence flows, lanes and diagram bounds.
// Rules from the plan:
//  - bound bytes, depth and element counts before mapping (see xml.ts);
//  - never infer executable behaviour: a task with no kind metadata is rejected;
//  - never execute an external expression language: conditionExpression text is kept only
//    when the caller explicitly asks to map it through WorkflowArchitect's own guard parser;
//  - gateways without pair ids are paired only when one compatible structured pair exists,
//    and that inference is reported so a person can confirm it;
//  - unsupported elements and attributes are reported, never silently dropped.
import { CanonicalError, canonicalJson } from './canonical.js';
import { MAX_DEPTH, MAX_OPS, parseExpr, type BinOp, type Expr, type Value } from './expr.js';
import { EXTENSION_NS } from './bpmn.js';
import { SCHEMA_VERSION, type Edge, type Lane, type LayoutBox, type NodeKind, type ProcessModel, type ProcessNode, type VarType, type VariableDecl } from './model.js';
import { XmlError, attr, childrenNamed, parseXml, type XmlElement, type XmlLimits } from './xml.js';

export const BPMN_NS = 'http://www.omg.org/spec/BPMN/20100524/MODEL';
export const BPMNDI_NS = 'http://www.omg.org/spec/BPMN/20100524/DI';
export const DC_NS = 'http://www.omg.org/spec/DD/20100524/DC';
export const DI_NS = 'http://www.omg.org/spec/DD/20100524/DI';

export interface ImportDiagnostic {
  code: string;
  severity: 'error' | 'warning';
  message: string;
  elementId?: string;
  line?: number;
}

export interface ImportOptions {
  /** Map plain conditionExpression text through WorkflowArchitect's guard parser (explicit opt-in). */
  mapConditionText?: boolean;
  /** Accept gateway pairs inferred from structure (reported as warnings). Default true. */
  inferPairs?: boolean;
  limits?: XmlLimits;
}

export interface ImportResult {
  ok: boolean;
  model: ProcessModel | null;
  diagnostics: ImportDiagnostic[];
  stats: { elements: number; nodes: number; edges: number; lanes: number; inferredPairs: number; ignored: number };
}

const BIN_OPS = new Set<BinOp>(['eq', 'ne', 'lt', 'le', 'gt', 'ge', 'and', 'or', 'add', 'sub', 'mul', 'div']);

/** Rebuilds a guard AST from untrusted JSON, enforcing the same shape and bounds as the parser. */
export function exprFromJson(value: unknown): Expr {
  let ops = 0;
  const walk = (v: unknown, depth: number): Expr => {
    if (++ops > MAX_OPS) throw new Error(`expression has more than ${MAX_OPS} operations`);
    if (depth > MAX_DEPTH) throw new Error(`expression nests deeper than ${MAX_DEPTH}`);
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('expression node must be an object');
    const o = v as Record<string, unknown>;
    switch (o.k) {
      case 'lit': {
        const x = o.value;
        if (x === null || typeof x === 'boolean' || typeof x === 'string' || (typeof x === 'number' && Number.isSafeInteger(x))) {
          return { k: 'lit', value: x as Value };
        }
        throw new Error('literal must be a boolean, safe integer, string or null');
      }
      case 'var':
        if (typeof o.name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(o.name) || o.name.startsWith('__')) throw new Error('variable name is not valid');
        return { k: 'var', name: o.name };
      case 'not':
        return { k: 'not', arg: walk(o.arg, depth + 1) };
      case 'bin':
        if (typeof o.op !== 'string' || !BIN_OPS.has(o.op as BinOp)) throw new Error(`unknown operator ${String(o.op)}`);
        return { k: 'bin', op: o.op as BinOp, left: walk(o.left, depth + 1), right: walk(o.right, depth + 1) };
      default:
        throw new Error(`unknown expression kind ${String(o.k)}`);
    }
  };
  return walk(value, 1);
}

const SUPPORTED_FLOW = new Set(['startEvent', 'endEvent', 'userTask', 'task', 'exclusiveGateway', 'parallelGateway']);
const KNOWN_PROCESS_CHILDREN = new Set([...SUPPORTED_FLOW, 'sequenceFlow', 'laneSet', 'extensionElements', 'documentation']);
const ALLOWED_ATTRS: Record<string, Set<string>> = {
  process: new Set(['id', 'name', 'isExecutable']),
  startEvent: new Set(['id', 'name']),
  endEvent: new Set(['id', 'name']),
  userTask: new Set(['id', 'name']),
  task: new Set(['id', 'name']),
  exclusiveGateway: new Set(['id', 'name', 'gatewayDirection', 'default']),
  parallelGateway: new Set(['id', 'name', 'gatewayDirection']),
  sequenceFlow: new Set(['id', 'name', 'sourceRef', 'targetRef']),
};
const ID = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;

export function importBpmn(xml: string, options: ImportOptions = {}): ImportResult {
  const diags: ImportDiagnostic[] = [];
  const stats = { elements: 0, nodes: 0, edges: 0, lanes: 0, inferredPairs: 0, ignored: 0 };
  const err = (code: string, message: string, el?: XmlElement, elementId?: string) =>
    diags.push({ code, severity: 'error', message, elementId: elementId ?? (el ? attr(el, 'id') : undefined), line: el?.line });
  const warn = (code: string, message: string, el?: XmlElement, elementId?: string) => {
    diags.push({ code, severity: 'warning', message, elementId: elementId ?? (el ? attr(el, 'id') : undefined), line: el?.line });
  };
  const fail = (): ImportResult => ({ ok: false, model: null, diagnostics: diags, stats });

  let root: XmlElement;
  try {
    root = parseXml(xml, options.limits);
  } catch (e) {
    if (e instanceof XmlError) {
      diags.push({ code: `xml_${e.code}`, severity: 'error', message: e.message, line: e.line });
      return fail();
    }
    throw e;
  }
  const count = (el: XmlElement): number => 1 + el.children.reduce((a, c) => a + count(c), 0);
  stats.elements = count(root);

  if (root.ns !== BPMN_NS || root.local !== 'definitions') {
    err('not_bpmn', 'The root element must be bpmn:definitions in the BPMN 2.0 MODEL namespace.', root);
    return fail();
  }
  const processes = childrenNamed(root, BPMN_NS, 'process');
  for (const c of root.children) {
    if (c.ns === BPMN_NS && c.local === 'process') continue;
    if (c.ns === BPMNDI_NS && c.local === 'BPMNDiagram') continue;
    if (c.ns === BPMN_NS && (c.local === 'collaboration' || c.local === 'message' || c.local === 'signal' || c.local === 'error')) {
      err('unsupported_element', `bpmn:${c.local} is outside the supported subset.`, c);
      continue;
    }
    if (c.ns === BPMN_NS && c.local === 'import') { err('external_import', 'bpmn:import would load another document; imports are not followed.', c); continue; }
    warn('ignored_element', `<${c.qname}> is not part of the supported subset and was ignored.`, c);
    stats.ignored++;
  }
  if (processes.length !== 1) {
    err('process_count', `Expected exactly one bpmn:process, found ${processes.length}.`, root);
    return fail();
  }
  const proc = processes[0];
  checkAttrs(proc, 'process');

  // ---------------------------------------------------------------- process metadata
  const ext = childrenNamed(proc, BPMN_NS, 'extensionElements')[0];
  const modelMeta = ext ? childrenNamed(ext, EXTENSION_NS, 'model')[0] : undefined;
  const rawPid = attr(proc, 'id') ?? 'imported';
  const modelId = sanitizeId(modelMeta ? attr(modelMeta, 'id') ?? rawPid : rawPid.replace(/^Process_/, ''));
  const title = (attr(proc, 'name') ?? 'Imported process').slice(0, 120);
  const variables: VariableDecl[] = [];
  const varsEl = ext ? childrenNamed(ext, EXTENSION_NS, 'variables')[0] : undefined;
  if (!varsEl) warn('no_variables', 'No WorkflowArchitect variable declarations were found; guards and forms that read data will not compile until variables are added.', proc);
  for (const v of varsEl ? childrenNamed(varsEl, EXTENSION_NS, 'variable') : []) {
    const decl = readVariable(v);
    if (typeof decl === 'string') err('bad_variable', decl, v);
    else if (variables.some((x) => x.name === decl.name)) err('duplicate_variable', `Variable "${decl.name}" is declared twice.`, v);
    else variables.push(decl);
  }

  // ---------------------------------------------------------------- lanes
  const lanes: Lane[] = [];
  const laneOf = new Map<string, string>();
  for (const set of childrenNamed(proc, BPMN_NS, 'laneSet')) {
    for (const laneEl of childrenNamed(set, BPMN_NS, 'lane')) {
      const id = attr(laneEl, 'id');
      if (!id || !ID.test(id)) { err('bad_id', 'A lane needs a simple id.', laneEl); continue; }
      lanes.push({ id, name: (attr(laneEl, 'name') ?? id).slice(0, 80) });
      for (const ref of childrenNamed(laneEl, BPMN_NS, 'flowNodeRef')) laneOf.set(ref.text.trim(), id);
      if (childrenNamed(laneEl, BPMN_NS, 'childLaneSet').length) { warn('nested_lanes', 'Nested lanes are flattened to their parent lane.', laneEl); stats.ignored++; }
    }
  }

  // ---------------------------------------------------------------- nodes
  const nodes: ProcessNode[] = [];
  const nodeEl = new Map<string, XmlElement>();
  const defaultEdgeOf = new Map<string, string>();
  for (const c of proc.children) {
    if (c.ns !== BPMN_NS) { warn('ignored_element', `<${c.qname}> is not part of the supported subset and was ignored.`, c); stats.ignored++; continue; }
    if (!KNOWN_PROCESS_CHILDREN.has(c.local)) {
      err('unsupported_element', `bpmn:${c.local} is outside the supported subset (start/end events, user tasks, tasks with WorkflowArchitect metadata, exclusive and parallel gateways).`, c);
      continue;
    }
    if (!SUPPORTED_FLOW.has(c.local)) continue;
    checkAttrs(c, c.local);
    const id = attr(c, 'id');
    if (!id || !ID.test(id)) { err('bad_id', `<${c.qname}> needs an id of letters, digits, "_", "." or "-".`, c); continue; }
    if (nodeEl.has(id)) { err('duplicate_id', `Id "${id}" is used twice.`, c); continue; }
    nodeEl.set(id, c);
    const label = (attr(c, 'name') ?? id).slice(0, 120);
    const cExt = childrenNamed(c, BPMN_NS, 'extensionElements')[0];
    const meta = cExt ? childrenNamed(cExt, EXTENSION_NS, 'node')[0] : undefined;
    const declared = meta ? attr(meta, 'kind') : undefined;
    for (const sub of c.children) {
      if (sub.ns === BPMN_NS && ['extensionElements', 'incoming', 'outgoing', 'documentation'].includes(sub.local)) continue;
      if (sub.ns === BPMN_NS && /EventDefinition$/.test(sub.local)) { err('unsupported_event', `${c.local} "${id}" has a ${sub.local}; only none start and end events are supported.`, sub, id); continue; }
      warn('ignored_element', `<${sub.qname}> inside "${id}" was ignored.`, sub, id);
      stats.ignored++;
    }
    let kind: NodeKind | null = null;
    const gatewayKind = (k: 'xor' | 'and'): NodeKind | null => {
      const dir = attr(c, 'gatewayDirection');
      if (dir === 'Diverging') return k === 'xor' ? 'xorSplit' : 'andSplit';
      if (dir === 'Converging') return k === 'xor' ? 'xorJoin' : 'andJoin';
      return null; // decided from edge counts below
    };
    switch (c.local) {
      case 'startEvent': kind = 'start'; break;
      case 'endEvent': kind = 'end'; break;
      case 'userTask': kind = 'human'; break;
      case 'exclusiveGateway': kind = gatewayKind('xor'); break;
      case 'parallelGateway': kind = gatewayKind('and'); break;
      case 'task':
        if (declared === 'assignment' || declared === 'delay') kind = declared;
        else { err('missing_metadata', `Task "${id}" has no WorkflowArchitect kind metadata. Executable behaviour is never guessed; add <wa:node kind="assignment|delay"/> or model it as a userTask.`, c); continue; }
        break;
    }
    if (declared && kind && declared !== kind) {
      err('kind_mismatch', `"${id}" is a ${c.local} but its metadata says ${declared}.`, c);
      continue;
    }
    const node: ProcessNode = { id, kind: (kind ?? (c.local === 'exclusiveGateway' ? 'xorSplit' : 'andSplit')) as NodeKind, label };
    (node as ProcessNode & { _undecided?: boolean })._undecided = kind === null;
    const lane = laneOf.get(id);
    if (lane) node.laneId = lane;
    const pair = meta ? attr(meta, 'pairId') : undefined;
    if (pair) node.pairId = pair;
    if (c.local === 'exclusiveGateway') { const d = attr(c, 'default'); if (d) defaultEdgeOf.set(id, d); }

    if (node.kind === 'human') {
      const h = cExt ? childrenNamed(cExt, EXTENSION_NS, 'human')[0] : undefined;
      if (!h || !attr(h, 'role')) { err('missing_metadata', `User task "${id}" needs <wa:human role="..."> so the engine knows who may claim it.`, c); continue; }
      const fields = childrenNamed(h, EXTENSION_NS, 'field').map((f) => ({
        variable: attr(f, 'variable') ?? '',
        label: (attr(f, 'label') ?? attr(f, 'variable') ?? '').slice(0, 80),
        required: attr(f, 'required') === 'true',
      }));
      node.config = { role: attr(h, 'role')!, form: { fields } };
    } else if (node.kind === 'assignment') {
      const assign: { target: string; expr: Expr }[] = [];
      for (const a of cExt ? childrenNamed(cExt, EXTENSION_NS, 'assign') : []) {
        try {
          assign.push({ target: attr(a, 'target') ?? '', expr: exprFromJson(JSON.parse(a.text)) });
        } catch (e) {
          err('bad_assignment', `Assignment in "${id}" is not a valid WorkflowArchitect expression: ${(e as Error).message}`, a, id);
        }
      }
      node.config = { assign };
    } else if (node.kind === 'delay') {
      const d = cExt ? childrenNamed(cExt, EXTENSION_NS, 'delay')[0] : undefined;
      const ms = d ? Number(attr(d, 'durationMs')) : NaN;
      if (!Number.isSafeInteger(ms) || ms < 0) { err('missing_metadata', `Delay "${id}" needs <wa:delay durationMs="..."> with a whole number of milliseconds.`, c); continue; }
      node.config = { durationMs: ms };
    } else {
      node.config = {};
    }
    nodes.push(node);
  }

  // ---------------------------------------------------------------- edges
  const edges: Edge[] = [];
  const nodeIds = new Set(nodes.map((n) => n.id));
  for (const f of childrenNamed(proc, BPMN_NS, 'sequenceFlow')) {
    checkAttrs(f, 'sequenceFlow');
    const id = attr(f, 'id');
    const from = attr(f, 'sourceRef'), to = attr(f, 'targetRef');
    if (!id || !ID.test(id)) { err('bad_id', 'A sequence flow needs a simple id.', f); continue; }
    if (!from || !to) { err('dangling_flow', `Flow "${id}" needs sourceRef and targetRef.`, f); continue; }
    if (!nodeIds.has(from) || !nodeIds.has(to)) {
      if (nodeEl.has(from) && nodeEl.has(to)) continue; // endpoint already reported
      err('dangling_flow', `Flow "${id}" connects to an element that is not an imported node.`, f);
      continue;
    }
    const edge: Edge = { id, from, to };
    const fExt = childrenNamed(f, BPMN_NS, 'extensionElements')[0];
    const guard = fExt ? childrenNamed(fExt, EXTENSION_NS, 'guard')[0] : undefined;
    const textCond = childrenNamed(f, BPMN_NS, 'conditionExpression')[0];
    if (guard) {
      try {
        edge.condition = exprFromJson(JSON.parse(guard.text));
        const pr = Number(attr(guard, 'priority') ?? '0');
        if (Number.isSafeInteger(pr) && pr > 0) edge.priority = pr;
      } catch (e) {
        err('bad_guard', `Guard on "${id}" is not a valid WorkflowArchitect expression: ${(e as Error).message}`, guard, id);
      }
    } else if (textCond && textCond.text.trim()) {
      if (options.mapConditionText) {
        try {
          edge.condition = parseExpr(textCond.text.trim());
          warn('condition_mapped', `Condition text on "${id}" was mapped through the WorkflowArchitect guard parser. Check it before publishing.`, textCond, id);
        } catch (e) {
          err('unmapped_condition', `Condition text on "${id}" is not in the WorkflowArchitect guard language: ${(e as Error).message}`, textCond, id);
        }
      } else {
        err('unmapped_condition', `Flow "${id}" has a plain conditionExpression. It is never executed as-is; re-import with condition mapping turned on, or add the guard in the designer.`, textCond, id);
      }
    }
    edges.push(edge);
  }
  for (const [gw, def] of defaultEdgeOf) {
    const e = edges.find((x) => x.id === def && x.from === gw);
    if (!e) err('bad_default', `Gateway "${gw}" names default flow "${def}", which does not leave it.`, undefined, gw);
    else { e.isDefault = true; delete e.condition; delete e.priority; }
  }
  // assign priorities to guarded edges that did not carry one, in document order
  const bySplit = new Map<string, Edge[]>();
  for (const e of edges) if (e.condition) bySplit.set(e.from, [...(bySplit.get(e.from) ?? []), e]);
  for (const list of bySplit.values()) {
    const used = new Set(list.map((e) => e.priority).filter((p): p is number => p !== undefined));
    let next = 1;
    for (const e of list) {
      if (e.priority !== undefined) continue;
      while (used.has(next)) next++;
      e.priority = next;
      used.add(next);
    }
  }

  // gateways with no direction: decide from edge counts
  const inCount = new Map<string, number>(), outCount = new Map<string, number>();
  for (const e of edges) { outCount.set(e.from, (outCount.get(e.from) ?? 0) + 1); inCount.set(e.to, (inCount.get(e.to) ?? 0) + 1); }
  for (const n of nodes as (ProcessNode & { _undecided?: boolean })[]) {
    if (n._undecided) {
      const ins = inCount.get(n.id) ?? 0, outs = outCount.get(n.id) ?? 0;
      const xor = n.kind.startsWith('xor');
      if (ins <= 1 && outs > 1) n.kind = xor ? 'xorSplit' : 'andSplit';
      else if (ins > 1 && outs <= 1) n.kind = xor ? 'xorJoin' : 'andJoin';
      else err('gateway_direction', `Gateway "${n.id}" has ${ins} incoming and ${outs} outgoing flows; mixed gateways are not supported.`, nodeEl.get(n.id));
    }
    delete n._undecided;
  }

  // ---------------------------------------------------------------- pairing
  if (options.inferPairs !== false) stats.inferredPairs = inferPairs(nodes, edges, (id, msg) => warn('pair_inferred', msg, nodeEl.get(id), id), (id, msg) => err('pair_unknown', msg, nodeEl.get(id), id));
  for (const n of nodes) {
    if ((n.kind.endsWith('Split') || n.kind.endsWith('Join')) && !n.pairId && options.inferPairs === false) {
      err('pair_unknown', `Gateway "${n.id}" has no pair metadata and pair inference is off.`, nodeEl.get(n.id));
    }
  }

  // ---------------------------------------------------------------- layout
  const layout: LayoutBox[] = [];
  for (const diagram of childrenNamed(root, BPMNDI_NS, 'BPMNDiagram')) {
    for (const plane of childrenNamed(diagram, BPMNDI_NS, 'BPMNPlane')) {
      for (const shape of childrenNamed(plane, BPMNDI_NS, 'BPMNShape')) {
        const ref = attr(shape, 'bpmnElement');
        const b = childrenNamed(shape, DC_NS, 'Bounds')[0];
        if (!ref || !b || !nodeIds.has(ref)) continue;
        const nums = ['x', 'y', 'width', 'height'].map((k) => Math.round(Number(attr(b, k))));
        if (nums.some((x) => !Number.isSafeInteger(x)) || nums[2] <= 0 || nums[3] <= 0) { warn('bad_bounds', `Shape for "${ref}" has unusable bounds and was placed automatically.`, b, ref); continue; }
        if (layout.some((l) => l.nodeId === ref)) continue;
        layout.push({ nodeId: ref, x: nums[0], y: nums[1], width: nums[2], height: nums[3] });
      }
    }
  }
  let auto = 0;
  for (const n of nodes) {
    if (layout.some((l) => l.nodeId === n.id)) continue;
    const small = n.kind === 'start' || n.kind === 'end';
    const gate = n.kind.endsWith('Split') || n.kind.endsWith('Join');
    layout.push({ nodeId: n.id, x: 40 + 180 * auto++, y: 400, width: small ? 44 : gate ? 56 : 132, height: small ? 44 : gate ? 56 : 56 });
  }
  if (auto) warn('auto_layout', `${auto} node(s) had no diagram shape and were placed in a row below the diagram.`);

  stats.nodes = nodes.length;
  stats.edges = edges.length;
  stats.lanes = lanes.length;
  const model: ProcessModel = { schemaVersion: SCHEMA_VERSION, id: modelId, title, variables, nodes, edges, lanes, layout };
  try {
    canonicalJson(model);
  } catch (e) {
    if (e instanceof CanonicalError) err('not_canonical', `Imported values cannot be encoded canonically: ${e.message}`);
    else throw e;
  }
  const ok = !diags.some((d) => d.severity === 'error');
  return { ok, model: ok ? model : null, diagnostics: diags, stats };

  function checkAttrs(el: XmlElement, kind: string) {
    const allowed = ALLOWED_ATTRS[kind];
    if (!allowed) return;
    for (const a of el.attrs) {
      if (a.ns === '' && allowed.has(a.local)) continue;
      warn('ignored_attribute', `Attribute ${a.qname} on ${kind} "${attr(el, 'id') ?? '?'}" is not supported and was ignored.`, el);
      stats.ignored++;
    }
  }
}

function sanitizeId(id: string): string {
  const s = id.replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 64);
  return s || 'imported';
}

function readVariable(v: XmlElement): VariableDecl | string {
  const name = attr(v, 'name') ?? '';
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) return `Variable name "${name}" is not valid.`;
  const type = attr(v, 'type') as VarType | undefined;
  if (type !== 'boolean' && type !== 'integer' && type !== 'string' && type !== 'enum') return `Variable "${name}" has unknown type "${String(type)}".`;
  const decl: VariableDecl = { name, type };
  const values = attr(v, 'values');
  if (values !== undefined) {
    try {
      const parsed = JSON.parse(values) as unknown;
      if (!Array.isArray(parsed) || parsed.length > 64 || !parsed.every((x) => typeof x === 'string' && x.length <= 80)) throw new Error();
      decl.values = parsed as string[];
    } catch {
      return `Variable "${name}" has an unreadable values list.`;
    }
  }
  for (const k of ['maxLength', 'min', 'max'] as const) {
    const raw = attr(v, k);
    if (raw === undefined) continue;
    const n = Number(raw);
    if (!Number.isSafeInteger(n)) return `Variable "${name}" has a non-integer ${k}.`;
    decl[k] = n;
  }
  if (attr(v, 'input') === 'true') decl.input = true;
  if (attr(v, 'restricted') === 'true') decl.restricted = true;
  return decl;
}

/**
 * Pairs splits and joins that carry no pair metadata. A split S pairs with join J when J has
 * the same gateway type, every branch leaving S reaches J, and J is the nearest such join
 * (by longest-path distance) with no tie. Returns how many pairs were inferred.
 */
function inferPairs(
  nodes: ProcessNode[], edges: Edge[],
  inferred: (id: string, msg: string) => void, unknown: (id: string, msg: string) => void,
): number {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out = new Map<string, string[]>();
  for (const e of edges) out.set(e.from, [...(out.get(e.from) ?? []), e.to]);
  // make declared pairs symmetric
  for (const n of nodes) {
    if (!n.pairId) continue;
    const other = byId.get(n.pairId);
    if (other && !other.pairId) other.pairId = n.id;
  }
  let count = 0;
  for (const s of nodes) {
    if (!s.kind.endsWith('Split') || s.pairId) continue;
    const joinKind = s.kind === 'xorSplit' ? 'xorJoin' : 'andJoin';
    const branches = out.get(s.id) ?? [];
    // distance from the split along each branch (bounded BFS; graph is small and should be acyclic)
    const reach = branches.map((start) => {
      const dist = new Map<string, number>([[start, 1]]);
      const queue = [start];
      let guard = 0;
      while (queue.length && guard++ < 5000) {
        const x = queue.shift()!;
        for (const y of out.get(x) ?? []) {
          if (!dist.has(y)) { dist.set(y, dist.get(x)! + 1); queue.push(y); }
        }
      }
      return dist;
    });
    const candidates = nodes
      .filter((j) => j.kind === joinKind && !j.pairId && reach.length > 0 && reach.every((r) => r.has(j.id)))
      .map((j) => ({ id: j.id, d: Math.max(...reach.map((r) => r.get(j.id)!)) }))
      .sort((a, b) => a.d - b.d);
    if (!candidates.length || (candidates.length > 1 && candidates[0].d === candidates[1].d)) {
      unknown(s.id, `Could not find one compatible join for split "${s.id}". Add <wa:node pairId="..."/> to the split and its join.`);
      continue;
    }
    const j = byId.get(candidates[0].id)!;
    s.pairId = j.id;
    j.pairId = s.id;
    inferred(s.id, `Split "${s.id}" was paired with join "${j.id}" from the graph structure. Confirm this pairing in the designer before publishing.`);
    count++;
  }
  for (const j of nodes) {
    if (j.kind.endsWith('Join') && !j.pairId) unknown(j.id, `Join "${j.id}" has no matching split.`);
  }
  return count;
}
