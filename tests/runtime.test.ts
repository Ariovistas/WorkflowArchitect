import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RuntimeError, claimTask, command, compile, completeTask, fireDueTimers, nextDueAt, parseExpr, procurementModel,
  releaseTask, startInstance, type CompiledIR, type Instance,
} from '../src/core/index.js';

const T0 = Date.UTC(2026, 0, 5, 9, 0, 0);
const pat = { id: 'pat', roles: ['requester'] };
const mo = { id: 'mo', roles: ['manager'] };
const fin = { id: 'fin', roles: ['finance'] };

function ir(model = procurementModel()): CompiledIR {
  const r = compile(model);
  assert.ok(r.ir, JSON.stringify(r.diagnostics));
  return r.ir;
}

function start(c: CompiledIR): Instance {
  return startInstance(c, { id: 'i1', processId: 'pr1', version: 1, input: { requester: 'pat' }, actor: 'pat', now: T0 });
}

function openTask(inst: Instance, nodeId: string) {
  const t = inst.tasks.find((x) => x.nodeId === nodeId && (x.status === 'open' || x.status === 'claimed'));
  assert.ok(t, `expected an open task at ${nodeId}; tasks: ${inst.tasks.map((x) => `${x.nodeId}:${x.status}`).join(', ')}`);
  return t;
}

function work(c: CompiledIR, inst: Instance, nodeId: string, actor: { id: string; roles: string[] }, values: Record<string, unknown>, now = T0) {
  const t = openTask(inst, nodeId);
  claimTask(inst, t.id, actor, t.rowVersion, now);
  completeTask(c, inst, t.id, actor, values, t.rowVersion, now);
}

test('approval path: both parallel branches run, the timer fires once, data merges', () => {
  const c = ir();
  const inst = start(c);
  work(c, inst, 'request', pat, { item: 'Laptop', amount: 1200 });
  work(c, inst, 'managerApproval', mo, { approval: 'approved' });
  assert.equal(inst.status, 'RUNNING');
  assert.equal(nextDueAt(inst), T0 + 60_000);
  assert.equal(fireDueTimers(c, inst, T0 + 30_000), 0);
  assert.equal(fireDueTimers(c, inst, T0 + 61_000), 1);
  assert.equal(fireDueTimers(c, inst, T0 + 120_000), 0, 'a timer fires at most once');
  assert.equal(inst.status, 'COMPLETED');
  assert.deepEqual(
    { recordDone: inst.data.recordDone, reviewDone: inst.data.reviewDone, approvedAmount: inst.data.approvedAmount },
    { recordDone: true, reviewDone: true, approvedAmount: 1200 },
  );
  assert.equal(inst.tokens.filter((t) => t.status === 'ready' || t.status === 'waiting').length, 0);
  for (let i = 1; i < inst.events.length; i++) assert.equal(inst.events[i].seq, inst.events[i - 1].seq + 1);
});

test('large amounts route to finance; rejection skips the parallel block', () => {
  const c = ir();
  const inst = start(c);
  work(c, inst, 'request', pat, { item: 'Server', amount: 50_000 });
  assert.ok(inst.tasks.some((t) => t.nodeId === 'financeApproval'));
  assert.ok(!inst.tasks.some((t) => t.nodeId === 'managerApproval'));
  work(c, inst, 'financeApproval', fin, { approval: 'rejected' });
  assert.equal(inst.status, 'COMPLETED');
  assert.equal(inst.timers.length, 0);
  assert.equal(inst.data.recordDone, undefined);
});

test('tasks check role, assignee, row version and field types', () => {
  const c = ir();
  const inst = start(c);
  const t = openTask(inst, 'request');
  assert.throws(() => claimTask(inst, t.id, mo, t.rowVersion, T0), (e: unknown) => e instanceof RuntimeError && e.code === 'forbidden');
  claimTask(inst, t.id, pat, t.rowVersion, T0);
  assert.throws(() => claimTask(inst, t.id, pat, t.rowVersion - 1, T0), (e: unknown) => e instanceof RuntimeError && e.code === 'stale_task');
  assert.throws(() => completeTask(c, inst, t.id, pat, { item: 'x', amount: 1.5 }, t.rowVersion, T0), (e: unknown) => e instanceof RuntimeError && e.code === 'invalid_field');
  assert.throws(() => completeTask(c, inst, t.id, pat, { item: 'x', amount: 5, approval: 'approved' }, t.rowVersion, T0), (e: unknown) => e instanceof RuntimeError && e.code === 'field_not_allowed');
  releaseTask(inst, t.id, pat, t.rowVersion, T0);
  assert.equal(t.status, 'open');
  assert.throws(() => startInstance(c, { id: 'i2', processId: 'pr1', version: 1, input: {}, actor: 'pat', now: T0 }), (e: unknown) => e instanceof RuntimeError && e.code === 'missing_input');
});

test('pause holds timers, resume catches up, cancel needs a reason and stops everything', () => {
  const c = ir();
  const inst = start(c);
  work(c, inst, 'request', pat, { item: 'Desk', amount: 300 });
  work(c, inst, 'managerApproval', mo, { approval: 'approved' });
  command(c, inst, 'pause', 'ana', { expectedSeq: inst.seq }, T0 + 1000);
  assert.equal(fireDueTimers(c, inst, T0 + 120_000), 0, 'paused instances do not fire timers');
  assert.throws(() => command(c, inst, 'resume', 'ana', { expectedSeq: inst.seq - 1 }, T0), (e: unknown) => e instanceof RuntimeError && e.code === 'stale_instance');
  command(c, inst, 'resume', 'ana', { expectedSeq: inst.seq }, T0 + 120_000);
  assert.equal(inst.status, 'COMPLETED', 'the overdue timer fires on resume');

  const other = start(c);
  assert.throws(() => command(c, other, 'cancel', 'ana', { reason: '  ' }, T0), (e: unknown) => e instanceof RuntimeError && e.code === 'reason_required');
  command(c, other, 'cancel', 'ana', { reason: 'duplicate request' }, T0);
  assert.equal(other.status, 'CANCELLED');
  assert.ok(other.tasks.every((t) => t.status === 'cancelled'));
});

test('a guard that cannot be evaluated blocks the case instead of guessing a route', () => {
  const m = procurementModel();
  m.edges.find((e) => e.id === 'e_to_manager')!.condition = parseExpr('amount / 7 <= 5000');
  const c = ir(m);
  const inst = start(c);
  work(c, inst, 'request', pat, { item: 'Chair', amount: 100 });
  assert.equal(inst.status, 'BLOCKED');
  assert.equal(inst.blocked?.code, 'inexact_division');
  assert.equal(inst.blocked?.nodeId, 'route');
});
