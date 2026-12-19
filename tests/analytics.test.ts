import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  claimTask, command, compile, completeTask, csvCell, distribution, histogram, observedReport, pausedDuration,
  procurementModel, reassignTask, startInstance, taskIntervals, toCsv,
} from '../src/core/index.js';

const MIN = 60_000;
const T0 = Date.UTC(2026, 0, 5, 9);

test('histogram uses a fixed nice bin width and counts every value', () => {
  const h = histogram([1 * MIN, 9 * MIN, 31 * MIN, 59 * MIN], 12);
  assert.equal(h.binWidthMs, 5 * MIN);
  assert.equal(h.bins.reduce((a, b) => a + b.count, 0) + h.overflow, 4);
  assert.equal(h.bins[0].fromMs, 0);
  assert.deepEqual(histogram([1, 2, 3], 12), histogram([3, 2, 1], 12), 'order does not matter');
});

test('histogram of nothing is empty', () => {
  const h = histogram([], 10);
  assert.equal(h.bins.length, 0);
  assert.equal(h.overflow, 0);
});

test('histogram bins are contiguous', () => {
  const h = histogram(Array.from({ length: 100 }, (_, i) => i * 7 * MIN), 10);
  for (let i = 1; i < h.bins.length; i++) assert.equal(h.bins[i].fromMs, h.bins[i - 1].toMs);
  assert.ok(h.bins.length <= 10);
});

test('distribution reports nearest-rank percentiles', () => {
  const d = distribution([5, 1, 4, 2, 3]);
  assert.equal(d.count, 5);
  assert.equal(d.meanMs, 3);
  assert.equal(d.p50Ms, 3);
  assert.equal(d.maxMs, 5);
  const empty = distribution([]);
  assert.equal(empty.count, 0);
  assert.equal(empty.meanMs, null);
});

function history() {
  const r = compile(procurementModel());
  const ir = r.ir!;
  const inst = startInstance(ir, { id: 'i1', processId: 'pr1', version: 1, input: { requester: 'pat' }, actor: 'pat', now: T0 });
  const t1 = inst.tasks[0];
  claimTask(inst, t1.id, { id: 'pat', roles: ['requester'] }, t1.rowVersion, T0 + 10 * MIN);
  completeTask(ir, inst, t1.id, { id: 'pat', roles: ['requester'] }, { item: 'Desk', amount: 300 }, undefined, T0 + 15 * MIN);
  const t2 = inst.tasks.find((t) => t.nodeId === 'managerApproval')!;
  claimTask(inst, t2.id, { id: 'mo', roles: ['manager'] }, undefined, T0 + 20 * MIN);
  reassignTask(inst, t2.id, 'ana', { id: 'lee', roles: ['manager'] }, 'holiday', undefined, T0 + 25 * MIN);
  return { ir, inst, t1, t2 };
}

test('task intervals measure wait to first claim and work time', () => {
  const { inst, t1, t2 } = history();
  const iv = taskIntervals(inst.events);
  const a = iv.get(t1.id)!;
  assert.equal(a.firstClaim! - a.createdAt, 10 * MIN);
  assert.equal(a.serviceMs, 5 * MIN);
  assert.equal(a.completedAt, T0 + 15 * MIN);
  assert.equal(iv.get(t2.id)!.reassigned, 1);
  assert.equal(iv.get(t2.id)!.completedAt, null);
});

test('paused time is measured, including an open pause', () => {
  const { ir, inst } = history();
  command(ir, inst, 'pause', 'ana', { reason: 'check' }, T0 + 30 * MIN);
  assert.equal(pausedDuration(inst, T0 + 40 * MIN), 10 * MIN);
  command(ir, inst, 'resume', 'ana', {}, T0 + 45 * MIN);
  assert.equal(pausedDuration(inst, T0 + 90 * MIN), 15 * MIN);
});

test('the observed report counts cases, tasks and reassignments per step', () => {
  const { ir, inst } = history();
  void ir;
  const labels: Record<string, [string, string]> = { request: ['Fill purchase request', 'requester'], managerApproval: ['Manager decision', 'manager'] };
  const rep = observedReport({ instances: [inst], nodeInfo: (_i, id) => ({ label: labels[id]?.[0] ?? id, role: labels[id]?.[1] ?? '' }), now: T0 + 60 * MIN });
  assert.equal(rep.counts.total, 1);
  assert.equal(rep.counts.RUNNING, 1);
  const mgr = rep.nodes.find((n) => n.nodeId === 'managerApproval')!;
  assert.equal(mgr.reassignments, 1);
  assert.match(rep.completeness.note, /still open/i);
});

test('csv cells are quoted and spreadsheet formulas neutralised', () => {
  assert.equal(csvCell('plain'), 'plain');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell('line\nbreak'), '"line\nbreak"');
  for (const bad of ['=1+1', '+SUM(A1)', '-2+3', '@cmd', '\t=x']) assert.ok(csvCell(bad).startsWith("'") || csvCell(bad).startsWith('"\''), `${bad} -> ${csvCell(bad)}`);
  assert.equal(csvCell(null), '');
  assert.equal(csvCell(42), '42');
  assert.equal(csvCell(-5), '-5', 'a plain negative number is still a number');
  assert.equal(csvCell(true), 'true');
});

test('toCsv writes a header and CRLF line endings', () => {
  const csv = toCsv(['a', 'b'], [[1, 'x'], [2, '=bad']]);
  assert.ok(csv.endsWith('\r\n'));
  const lines = csv.trimEnd().split('\r\n');
  assert.equal(lines[0], 'a,b');
  assert.equal(lines.length, 3);
  assert.ok(!lines[2].includes(',=bad'));
});
