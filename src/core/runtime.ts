// Token runtime (plan C10-C12, S04 "Token execution and concurrency invariants").
// Pure and deterministic: the caller supplies the clock and persists the result atomically.
// Every function mutates the instance passed in, so callers work on a copy and commit it
// only if no RuntimeError was thrown.
import { canonicalJson } from './canonical.js';
import { checkValue, evaluate, type Value } from './expr.js';
import { sha256Hex } from './sha256.js';
import { assignmentConfig, cmp, delayConfig, humanConfig, type FormField, type VariableDecl } from './model.js';
import type { CompiledIR } from './compiler.js';

export type InstanceStatus = 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'CANCELLED' | 'BLOCKED';
export type Data = Record<string, Value>;

export interface Token {
  id: string;
  nodeId: string;
  status: 'ready' | 'waiting' | 'done' | 'cancelled';
  activation: number;
  /** fork ids, outermost first */
  frames: string[];
  /** writes made since the innermost fork */
  patch: Data;
  branch: number | null;
}

export interface Fork {
  id: string;
  splitId: string;
  joinId: string;
  expected: number;
  parentFrames: string[];
  parentPatch: Data;
  parentBranch: number | null;
  arrivals: { branch: number; tokenId: string; patch: Data }[];
  status: 'open' | 'joined' | 'cancelled';
}

export interface Task {
  id: string;
  tokenId: string;
  nodeId: string;
  label: string;
  role: string;
  status: 'open' | 'claimed' | 'completed' | 'cancelled';
  assignee: string | null;
  rowVersion: number;
  fields: FormField[];
  createdAt: number;
  claimedAt: number | null;
  completedAt: number | null;
}

export interface Timer {
  id: string;
  tokenId: string;
  nodeId: string;
  dueAt: number;
  status: 'pending' | 'fired' | 'cancelled';
}

export interface InstanceEvent {
  seq: number;
  ts: number;
  kind: string;
  actor: string | null;
  nodeId?: string;
  edgeId?: string;
  detail?: Record<string, unknown>;
  /** hash of the previous event ('' for the first): the history is an append-only hash chain */
  prev?: string;
  hash?: string;
}

export interface Instance {
  id: string;
  processId: string;
  version: number;
  semanticHash: string;
  status: InstanceStatus;
  /** number of the last event; commands may name it to detect stale views */
  seq: number;
  data: Data;
  tokens: Token[];
  forks: Fork[];
  tasks: Task[];
  timers: Timer[];
  events: InstanceEvent[];
  startedAt: number;
  endedAt: number | null;
  startedBy: string;
  blocked: { code: string; message: string; nodeId?: string } | null;
  counters: { token: number; task: number; timer: number; fork: number };
}

export interface Actor {
  id: string;
  roles: string[];
}

export class RuntimeError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 409) {
    super(message);
  }
}

const STEP_LIMIT = 10_000;

const pad = (n: number) => String(n).padStart(4, '0');

function emit(inst: Instance, now: number, kind: string, actor: string | null, extra: Partial<InstanceEvent> = {}): void {
  inst.seq += 1;
  const prev = inst.events.at(-1)?.hash ?? '';
  const event: InstanceEvent = { seq: inst.seq, ts: now, kind, actor, ...extra, prev };
  event.hash = eventHash(event);
  inst.events.push(event);
}

/** SHA-256 over the previous hash and the canonical event body (everything but its own hash). */
export function eventHash(e: InstanceEvent): string {
  const body: Record<string, unknown> = { ...e };
  delete body.hash;
  return sha256Hex(`workflowarchitect.event.v1\n${e.prev ?? ''}\n${canonicalJson(body)}`);
}

export interface ChainCheck {
  ok: boolean;
  events: number;
  /** first sequence number whose hash, link or numbering is wrong */
  brokenAt: number | null;
  reason: string | null;
  head: string | null;
}

/** Recomputes the event hash chain; any edit, removal or reordering of an event is detected. */
export function verifyEventChain(events: readonly InstanceEvent[]): ChainCheck {
  let prev = '';
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    const fail = (reason: string): ChainCheck => ({ ok: false, events: events.length, brokenAt: e.seq ?? i + 1, reason, head: null });
    if (e.seq !== i + 1) return fail(`expected event ${i + 1}, found ${String(e.seq)}`);
    if ((e.prev ?? '') !== prev) return fail('the link to the previous event does not match');
    if (e.hash !== eventHash(e)) return fail('the event body does not match its hash');
    prev = e.hash;
  }
  return { ok: true, events: events.length, brokenAt: null, reason: null, head: prev || null };
}

function varMap(ir: CompiledIR): Map<string, VariableDecl> {
  return new Map(ir.variables.map((v) => [v.name, v]));
}

export function startInstance(
  ir: CompiledIR,
  opts: { id: string; processId: string; version: number; input: Record<string, unknown>; actor: string; now: number },
): Instance {
  const vars = varMap(ir);
  const data: Data = {};
  for (const [key, value] of Object.entries(opts.input ?? {})) {
    const decl = vars.get(key);
    if (!decl || !decl.input) throw new RuntimeError('unknown_input', `'${key}' is not an input of this process.`, 422);
    const problem = checkValue(decl, value);
    if (problem) throw new RuntimeError('invalid_input', problem, 422);
    data[key] = value as Value;
  }
  for (const decl of ir.variables) {
    if (decl.input && !(decl.name in data)) throw new RuntimeError('missing_input', `Input '${decl.name}' is required.`, 422);
  }
  const inst: Instance = {
    id: opts.id,
    processId: opts.processId,
    version: opts.version,
    semanticHash: ir.semanticHash,
    status: 'RUNNING',
    seq: 0,
    data,
    tokens: [],
    forks: [],
    tasks: [],
    timers: [],
    events: [],
    startedAt: opts.now,
    endedAt: null,
    startedBy: opts.actor,
    blocked: null,
    counters: { token: 0, task: 0, timer: 0, fork: 0 },
  };
  emit(inst, opts.now, 'instance_started', opts.actor, { detail: { inputs: Object.keys(data).sort(cmp) } });
  newToken(inst, ir.entry, [], {}, null);
  run(ir, inst, opts.now);
  return inst;
}

function newToken(inst: Instance, nodeId: string, frames: string[], patch: Data, branch: number | null): Token {
  inst.counters.token += 1;
  const t: Token = { id: `${inst.id}.t${pad(inst.counters.token)}`, nodeId, status: 'ready', activation: 1, frames, patch, branch };
  inst.tokens.push(t);
  return t;
}

/** Root data overlaid with each enclosing fork's base and the token's own writes. */
export function effectiveData(inst: Instance, token: Token): Data {
  const view: Data = { ...inst.data };
  for (const forkId of token.frames) Object.assign(view, forkOf(inst, forkId).parentPatch);
  Object.assign(view, token.patch);
  return view;
}

function forkOf(inst: Instance, id: string): Fork {
  const f = inst.forks.find((x) => x.id === id);
  if (!f) throw new RuntimeError('corrupt_state', `fork ${id} is missing`, 500);
  return f;
}

function write(inst: Instance, token: Token, values: Data): void {
  if (token.frames.length === 0) Object.assign(inst.data, values);
  else Object.assign(token.patch, values);
}

function advance(ir: CompiledIR, inst: Instance, token: Token, edgeId: string): void {
  token.nodeId = ir.edgesById[edgeId].to;
  token.activation += 1;
  token.status = 'ready';
}

function block(inst: Instance, now: number, code: string, message: string, nodeId?: string): void {
  inst.status = 'BLOCKED';
  inst.blocked = { code, message, nodeId };
  emit(inst, now, 'instance_blocked', null, { nodeId, detail: { code, message } });
}

/** Execute ready tokens until none is ready. Order: smallest token id first. */
export function run(ir: CompiledIR, inst: Instance, now: number): void {
  for (let steps = 0; inst.status === 'RUNNING'; steps++) {
    if (steps > STEP_LIMIT) { block(inst, now, 'step_limit', 'too many steps in one transition'); return; }
    const token = inst.tokens.filter((t) => t.status === 'ready').sort((a, b) => cmp(a.id, b.id))[0];
    if (!token) break;
    step(ir, inst, token, now);
  }
  if (inst.status === 'RUNNING' && !inst.tokens.some((t) => t.status === 'ready' || t.status === 'waiting')) {
    inst.status = 'COMPLETED';
    inst.endedAt = now;
    emit(inst, now, 'instance_completed', null);
  }
}

function step(ir: CompiledIR, inst: Instance, token: Token, now: number): void {
  const node = ir.nodesById[token.nodeId];
  const outs = ir.outgoingById[node.id];
  emit(inst, now, 'node_entered', null, { nodeId: node.id, detail: { token: token.id } });
  switch (node.kind) {
    case 'start':
    case 'xorJoin':
      advance(ir, inst, token, outs[0]);
      return;
    case 'end':
      token.status = 'done';
      return;
    case 'human': {
      const cfg = humanConfig(node);
      inst.counters.task += 1;
      const task: Task = {
        id: `${inst.id}.k${pad(inst.counters.task)}`,
        tokenId: token.id,
        nodeId: node.id,
        label: node.label,
        role: cfg.role,
        status: 'open',
        assignee: null,
        rowVersion: 1,
        fields: cfg.form.fields,
        createdAt: now,
        claimedAt: null,
        completedAt: null,
      };
      inst.tasks.push(task);
      token.status = 'waiting';
      emit(inst, now, 'task_created', null, { nodeId: node.id, detail: { task: task.id, role: cfg.role } });
      return;
    }
    case 'assignment': {
      const view = effectiveData(inst, token);
      const vars = varMap(ir);
      const candidate: Data = {};
      for (const a of assignmentConfig(node).assign) {
        const r = evaluate(a.expr, view); // every source is read from the pre-state
        if (!r.ok) { block(inst, now, r.code, `${node.label}: ${r.message}`, node.id); return; }
        const problem = checkValue(vars.get(a.target)!, r.value);
        if (problem) { block(inst, now, 'invalid_assignment', `${node.label}: ${problem}`, node.id); return; }
        candidate[a.target] = r.value;
      }
      write(inst, token, candidate); // applied atomically, only after every expression succeeded
      emit(inst, now, 'assignment_applied', null, { nodeId: node.id, detail: { targets: Object.keys(candidate).sort(cmp) } });
      advance(ir, inst, token, outs[0]);
      return;
    }
    case 'delay': {
      inst.counters.timer += 1;
      const timer: Timer = {
        id: `${inst.id}.m${pad(inst.counters.timer)}`, tokenId: token.id, nodeId: node.id,
        dueAt: now + delayConfig(node).durationMs, status: 'pending',
      };
      inst.timers.push(timer);
      token.status = 'waiting';
      emit(inst, now, 'timer_scheduled', null, { nodeId: node.id, detail: { timer: timer.id, dueAt: timer.dueAt } });
      return;
    }
    case 'xorSplit': {
      const view = effectiveData(inst, token);
      for (const edgeId of outs) {
        const edge = ir.edgesById[edgeId];
        if (edge.isDefault) {
          emit(inst, now, 'route_chosen', null, { nodeId: node.id, edgeId, detail: { by: 'default' } });
          advance(ir, inst, token, edgeId);
          return;
        }
        const r = evaluate(edge.condition!, view);
        // An evaluation error blocks the instance even if a default exists.
        if (!r.ok) { block(inst, now, r.code, `Guard on ${edgeId}: ${r.message}`, node.id); return; }
        if (r.value === true) {
          emit(inst, now, 'route_chosen', null, { nodeId: node.id, edgeId, detail: { by: 'guard', priority: edge.priority } });
          advance(ir, inst, token, edgeId);
          return;
        }
      }
      block(inst, now, 'no_route', 'no guard matched and no default edge', node.id);
      return;
    }
    case 'andSplit': {
      inst.counters.fork += 1;
      const fork: Fork = {
        id: `${inst.id}.f${pad(inst.counters.fork)}`, splitId: node.id, joinId: node.pairId!, expected: outs.length,
        parentFrames: token.frames, parentPatch: token.patch, parentBranch: token.branch, arrivals: [], status: 'open',
      };
      inst.forks.push(fork);
      token.status = 'done';
      outs.forEach((edgeId, i) => newToken(inst, ir.edgesById[edgeId].to, [...token.frames, fork.id], {}, i));
      emit(inst, now, 'fork_created', null, { nodeId: node.id, detail: { fork: fork.id, branches: outs.length } });
      return;
    }
    case 'andJoin': {
      const forkId = token.frames[token.frames.length - 1];
      const fork = forkId ? forkOf(inst, forkId) : undefined;
      if (!fork || fork.joinId !== node.id) { block(inst, now, 'join_mismatch', 'token reached a join that does not close its fork', node.id); return; }
      if (fork.arrivals.some((a) => a.branch === token.branch)) { block(inst, now, 'duplicate_arrival', 'branch arrived twice', node.id); return; }
      fork.arrivals.push({ branch: token.branch ?? -1, tokenId: token.id, patch: token.patch });
      token.status = 'done';
      emit(inst, now, 'join_arrival', null, { nodeId: node.id, detail: { fork: fork.id, branch: token.branch, arrived: fork.arrivals.length, expected: fork.expected } });
      if (fork.arrivals.length < fork.expected) return;
      const merged: Data = {};
      for (const a of [...fork.arrivals].sort((x, y) => x.branch - y.branch)) {
        for (const [k, v] of Object.entries(a.patch)) {
          if (k in merged) { block(inst, now, 'merge_conflict', `two branches wrote '${k}'`, node.id); return; }
          merged[k] = v;
        }
      }
      fork.status = 'joined';
      const next = newToken(inst, node.id, fork.parentFrames, { ...fork.parentPatch }, fork.parentBranch);
      write(inst, next, merged);
      emit(inst, now, 'join_completed', null, { nodeId: node.id, detail: { fork: fork.id, token: next.id } });
      advance(ir, inst, next, outs[0]);
      return;
    }
  }
}

function requireStatus(inst: Instance, allowed: InstanceStatus[]): void {
  if (!allowed.includes(inst.status)) {
    throw new RuntimeError('invalid_state', `The instance is ${inst.status.toLowerCase()}; this needs ${allowed.map((s) => s.toLowerCase()).join(' or ')}.`);
  }
}

function findTask(inst: Instance, taskId: string): Task {
  const task = inst.tasks.find((t) => t.id === taskId);
  if (!task) throw new RuntimeError('not_found', 'task not found', 404);
  return task;
}

function checkRow(task: Task, expected: number | undefined): void {
  if (expected !== undefined && expected !== task.rowVersion) {
    throw new RuntimeError('stale_task', `The task changed (version ${task.rowVersion}, you had ${expected}). Reload it.`);
  }
}

export function claimTask(inst: Instance, taskId: string, actor: Actor, expectedRow: number | undefined, now: number): Task {
  requireStatus(inst, ['RUNNING']);
  const task = findTask(inst, taskId);
  checkRow(task, expectedRow);
  if (!actor.roles.includes(task.role)) throw new RuntimeError('forbidden', `Only the ${task.role} role can claim this task.`, 403);
  if (task.status !== 'open') throw new RuntimeError('not_claimable', `The task is ${task.status}.`);
  task.status = 'claimed';
  task.assignee = actor.id;
  task.claimedAt = now;
  task.rowVersion += 1;
  emit(inst, now, 'task_claimed', actor.id, { nodeId: task.nodeId, detail: { task: task.id } });
  return task;
}

export function releaseTask(inst: Instance, taskId: string, actor: Actor, expectedRow: number | undefined, now: number): Task {
  requireStatus(inst, ['RUNNING', 'PAUSED']);
  const task = findTask(inst, taskId);
  checkRow(task, expectedRow);
  if (task.status !== 'claimed' || task.assignee !== actor.id) throw new RuntimeError('not_assignee', 'Only the person who claimed the task can release it.', 403);
  task.status = 'open';
  task.assignee = null;
  task.claimedAt = null;
  task.rowVersion += 1;
  emit(inst, now, 'task_released', actor.id, { nodeId: task.nodeId, detail: { task: task.id } });
  return task;
}

export function completeTask(
  ir: CompiledIR, inst: Instance, taskId: string, actor: Actor, values: Record<string, unknown>,
  expectedRow: number | undefined, now: number,
): Task {
  requireStatus(inst, ['RUNNING']);
  const task = findTask(inst, taskId);
  checkRow(task, expectedRow);
  if (task.status !== 'claimed' || task.assignee !== actor.id) throw new RuntimeError('not_assignee', 'Claim the task before completing it.', 403);
  const vars = varMap(ir);
  const allowed = new Map(task.fields.map((f) => [f.variable, f]));
  const accepted: Data = {};
  for (const [key, value] of Object.entries(values ?? {})) {
    if (!allowed.has(key)) throw new RuntimeError('field_not_allowed', `This task cannot write '${key}'.`, 422);
    if (value === null || value === undefined || value === '') continue;
    const problem = checkValue(vars.get(key)!, value);
    if (problem) throw new RuntimeError('invalid_field', problem, 422);
    accepted[key] = value as Value;
  }
  for (const f of task.fields) if (f.required && !(f.variable in accepted)) throw new RuntimeError('missing_field', `'${f.label}' is required.`, 422);
  const token = inst.tokens.find((t) => t.id === task.tokenId)!;
  write(inst, token, accepted);
  task.status = 'completed';
  task.completedAt = now;
  task.rowVersion += 1;
  emit(inst, now, 'task_completed', actor.id, { nodeId: task.nodeId, detail: { task: task.id, fields: Object.keys(accepted).sort(cmp) } });
  advance(ir, inst, token, ir.outgoingById[task.nodeId][0]);
  run(ir, inst, now);
  return task;
}

/** Operator reassignment (plan C11): needs a reason; the new assignee must hold the task's role. */
export function reassignTask(
  inst: Instance, taskId: string, operator: string, target: Actor, reason: string, expectedRow: number | undefined, now: number,
): Task {
  requireStatus(inst, ['RUNNING', 'PAUSED']);
  const task = findTask(inst, taskId);
  checkRow(task, expectedRow);
  if (task.status !== 'open' && task.status !== 'claimed') throw new RuntimeError('not_reassignable', `The task is ${task.status}.`);
  if (!reason || !reason.trim()) throw new RuntimeError('reason_required', 'Give a reason for the reassignment.', 422);
  if (!target.roles.includes(task.role)) throw new RuntimeError('ineligible_assignee', `${target.id} does not hold the ${task.role} role.`, 422);
  const from = task.assignee;
  if (from === target.id) throw new RuntimeError('same_assignee', `${target.id} already holds this task.`);
  task.status = 'claimed';
  task.assignee = target.id;
  task.claimedAt = now;
  task.rowVersion += 1;
  emit(inst, now, 'task_reassigned', operator, { nodeId: task.nodeId, detail: { task: task.id, from, to: target.id, reason: reason.trim().slice(0, 300) } });
  return task;
}

/** Fire every pending timer that is due. Returns how many fired. A timer fires at most once. */
export function fireDueTimers(ir: CompiledIR, inst: Instance, now: number): number {
  if (inst.status !== 'RUNNING') return 0;
  const due = inst.timers.filter((t) => t.status === 'pending' && t.dueAt <= now).sort((a, b) => a.dueAt - b.dueAt || cmp(a.id, b.id));
  for (const timer of due) {
    if (inst.status !== 'RUNNING') break;
    timer.status = 'fired';
    emit(inst, now, 'timer_fired', null, { nodeId: timer.nodeId, detail: { timer: timer.id, dueAt: timer.dueAt } });
    const token = inst.tokens.find((t) => t.id === timer.tokenId)!;
    advance(ir, inst, token, ir.outgoingById[timer.nodeId][0]);
    run(ir, inst, now);
  }
  return due.length;
}

export function nextDueAt(inst: Instance): number | null {
  if (inst.status !== 'RUNNING') return null;
  const pending = inst.timers.filter((t) => t.status === 'pending').map((t) => t.dueAt);
  return pending.length ? Math.min(...pending) : null;
}

export function command(
  ir: CompiledIR, inst: Instance, kind: 'pause' | 'resume' | 'cancel', actor: string,
  opts: { expectedSeq?: number; reason?: string }, now: number,
): void {
  if (opts.expectedSeq !== undefined && opts.expectedSeq !== inst.seq) {
    throw new RuntimeError('stale_instance', `The instance moved on (event ${inst.seq}, you had ${opts.expectedSeq}). Reload it.`);
  }
  if (kind === 'pause') {
    requireStatus(inst, ['RUNNING']);
    inst.status = 'PAUSED';
    emit(inst, now, 'instance_paused', actor, { detail: { reason: opts.reason ?? null } });
    return;
  }
  if (kind === 'resume') {
    requireStatus(inst, ['PAUSED']);
    inst.status = 'RUNNING';
    emit(inst, now, 'instance_resumed', actor);
    run(ir, inst, now);
    fireDueTimers(ir, inst, now);
    return;
  }
  requireStatus(inst, ['RUNNING', 'PAUSED', 'BLOCKED']);
  if (!opts.reason || !opts.reason.trim()) throw new RuntimeError('reason_required', 'Give a reason for cancelling.', 422);
  inst.status = 'CANCELLED';
  inst.endedAt = now;
  for (const t of inst.tokens) if (t.status === 'ready' || t.status === 'waiting') t.status = 'cancelled';
  for (const t of inst.tasks) if (t.status === 'open' || t.status === 'claimed') { t.status = 'cancelled'; t.rowVersion += 1; }
  for (const t of inst.timers) if (t.status === 'pending') t.status = 'cancelled';
  for (const f of inst.forks) if (f.status === 'open') f.status = 'cancelled';
  emit(inst, now, 'instance_cancelled', actor, { detail: { reason: opts.reason.trim().slice(0, 300) } });
}

/** Data with restricted variables removed, for reports and monitors. */
export function visibleData(ir: CompiledIR, data: Data): Data {
  const restricted = new Set(ir.variables.filter((v) => v.restricted).map((v) => v.name));
  return Object.fromEntries(Object.entries(data).filter(([k]) => !restricted.has(k)));
}
