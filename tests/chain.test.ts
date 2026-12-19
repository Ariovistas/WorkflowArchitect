import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RuntimeError, claimTask, command, compile, eventHash, procurementModel, reassignTask, startInstance, verifyEventChain,
  type Instance,
} from '../src/core/index.js';

const T0 = Date.UTC(2026, 0, 5, 9);
const ir = compile(procurementModel()).ir!;
const fresh = (): Instance => startInstance(ir, { id: 'i1', processId: 'pr1', version: 1, input: { requester: 'pat' }, actor: 'pat', now: T0 });
const rtCode = (fn: () => unknown) => { try { fn(); } catch (e) { assert.ok(e instanceof RuntimeError, String(e)); return e.code; } return null; };

test('every event links to the one before it', () => {
  const inst = fresh();
  assert.ok(inst.events.length >= 2);
  for (let i = 1; i < inst.events.length; i++) assert.equal(inst.events[i].prev, inst.events[i - 1].hash);
  assert.equal(inst.events[0].prev, '');
  for (const e of inst.events) assert.equal(eventHash(e), e.hash);
  const c = verifyEventChain(inst.events);
  assert.equal(c.ok, true);
  assert.equal(c.head, inst.events.at(-1)!.hash);
});

test('editing an event body is detected at that event', () => {
  const inst = fresh();
  inst.events[1].actor = 'mallory';
  const c = verifyEventChain(inst.events);
  assert.equal(c.ok, false);
  assert.equal(c.brokenAt, inst.events[1].seq);
});

test('recomputing the edited hash still breaks the next link', () => {
  const inst = fresh();
  inst.events[0].actor = 'mallory';
  inst.events[0].hash = eventHash(inst.events[0]);
  const c = verifyEventChain(inst.events);
  assert.equal(c.ok, false);
  assert.equal(c.brokenAt, inst.events[1].seq);
});

test('deleting or reordering events is detected', () => {
  const a = fresh();
  a.events.splice(1, 1);
  assert.equal(verifyEventChain(a.events).ok, false);
  const b = fresh();
  [b.events[0], b.events[1]] = [b.events[1], b.events[0]];
  assert.equal(verifyEventChain(b.events).ok, false);
});

test('an empty history verifies trivially', () => {
  const c = verifyEventChain([]);
  assert.equal(c.ok, true);
  assert.equal(c.head, null);
});

test('reassignment needs a reason and records who moved it', () => {
  const inst = fresh();
  const t = inst.tasks[0];
  assert.equal(rtCode(() => reassignTask(inst, t.id, 'ana', { id: 'pat2', roles: ['requester'] }, '  ', undefined, T0)), 'reason_required');
  const moved = reassignTask(inst, t.id, 'ana', { id: 'pat2', roles: ['requester'] }, 'cover', undefined, T0 + 1);
  assert.equal(moved.assignee, 'pat2');
  assert.equal(moved.status, 'claimed');
  const ev = inst.events.at(-1)!;
  assert.equal(ev.kind, 'task_reassigned');
  assert.equal(ev.actor, 'ana');
  assert.ok(verifyEventChain(inst.events).ok);
});

test('reassignment to someone without the role is refused', () => {
  const inst = fresh();
  const t = inst.tasks[0];
  assert.equal(rtCode(() => reassignTask(inst, t.id, 'ana', { id: 'fin', roles: ['finance'] }, 'cover', undefined, T0)), 'ineligible_assignee');
});

test('reassignment checks the row version', () => {
  const inst = fresh();
  const t = inst.tasks[0];
  claimTask(inst, t.id, { id: 'pat', roles: ['requester'] }, t.rowVersion, T0);
  assert.equal(rtCode(() => reassignTask(inst, t.id, 'ana', { id: 'pat2', roles: ['requester'] }, 'cover', t.rowVersion - 1, T0)), 'stale_task');
});

test('reassignment works while paused but not after cancel', () => {
  const inst = fresh();
  const t = inst.tasks[0];
  command(ir, inst, 'pause', 'ana', { reason: 'check' }, T0);
  assert.equal(reassignTask(inst, t.id, 'ana', { id: 'pat2', roles: ['requester'] }, 'cover', undefined, T0).assignee, 'pat2');
  command(ir, inst, 'cancel', 'ana', { reason: 'dup' }, T0);
  assert.notEqual(rtCode(() => reassignTask(inst, t.id, 'ana', { id: 'pat', roles: ['requester'] }, 'back', undefined, T0)), null);
});

test('commands extend the chain', () => {
  const inst = fresh();
  const before = inst.events.length;
  command(ir, inst, 'pause', 'ana', { reason: 'x' }, T0);
  command(ir, inst, 'resume', 'ana', {}, T0);
  assert.equal(inst.events.length, before + 2);
  assert.ok(verifyEventChain(inst.events).ok);
});
