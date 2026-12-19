import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TEMPLATES, claimTask, compile, completeTask, defaultScenarioFor, fireDueTimers, nextDueAt, simulate, startInstance,
  verifyEventChain, type CompiledIR, type Instance, type ProcessModel,
} from '../src/core/index.js';

const T0 = Date.UTC(2026, 0, 5, 9);

function pick(model: ProcessModel, name: string, overrides: Record<string, unknown>): unknown {
  if (name in overrides) return overrides[name];
  const v = model.variables.find((x) => x.name === name)!;
  switch (v.type) {
    case 'string': return /date/i.test(name) ? '2026-02-02' : `synthetic ${name}`.slice(0, v.maxLength ?? 200);
    case 'integer': return 3;
    case 'boolean': return true;
    case 'enum': return v.values![0];
    default: return null;
  }
}

/** Works every open task with simple values and fires timers until the instance ends. */
function autopilot(name: string, overrides: Record<string, unknown> = {}) {
  const model = TEMPLATES[name]();
  const r = compile(model);
  assert.ok(r.ir, JSON.stringify(r.diagnostics));
  const ir: CompiledIR = r.ir;
  const input: Record<string, unknown> = {};
  for (const v of model.variables) if (v.input) input[v.name] = pick(model, v.name, overrides);
  let now = T0;
  const inst: Instance = startInstance(ir, { id: 'i1', processId: 'p', version: 1, input, actor: 'tester', now });
  const visited: string[] = [];
  for (let guard = 0; guard < 50 && inst.status === 'RUNNING'; guard++) {
    const open = inst.tasks.find((t) => t.status === 'open');
    if (open) {
      const node = model.nodes.find((n) => n.id === open.nodeId)!;
      const cfg = node.config as { role: string; form: { fields: { variable: string }[] } };
      const actor = { id: `u-${cfg.role}`, roles: [cfg.role] };
      const values = Object.fromEntries(cfg.form.fields.map((f) => [f.variable, pick(model, f.variable, overrides)]));
      now += 60_000;
      claimTask(inst, open.id, actor, open.rowVersion, now);
      completeTask(ir, inst, open.id, actor, values, undefined, now);
      visited.push(open.nodeId);
      continue;
    }
    const due = nextDueAt(inst);
    assert.ok(due !== null, `stuck with no task and no timer: ${inst.tokens.map((t) => `${t.nodeId}:${t.status}`).join(', ')}`);
    now = due;
    fireDueTimers(ir, inst, now);
  }
  return { model, ir, inst, visited };
}

for (const name of Object.keys(TEMPLATES)) {
  test(`${name} template compiles with no errors`, () => {
    const r = compile(TEMPLATES[name]());
    assert.ok(r.ir);
    assert.equal(r.diagnostics.filter((d) => d.severity === 'error').length, 0);
  });

  test(`${name} template runs to completion with a valid event chain`, () => {
    const { inst } = autopilot(name);
    assert.equal(inst.status, 'COMPLETED');
    assert.ok(verifyEventChain(inst.events).ok);
    assert.equal(inst.tokens.filter((t) => t.status === 'ready' || t.status === 'waiting').length, 0);
  });

  test(`${name} template simulates deterministically from its default scenario`, () => {
    const r = compile(TEMPLATES[name]());
    const s = defaultScenarioFor(r.ir!, 3);
    if (s.arrivals.kind === 'interval') s.arrivals.count = Math.min(s.arrivals.count, 40);
    s.replications = 2;
    const a = simulate(r.ir!, s, () => 0);
    const b = simulate(r.ir!, s, () => 0);
    assert.deepEqual(a.summary, b.summary);
    assert.ok(a.summary.completed > 0);
  });
}

test('invoice: small amounts are auto-approved with no human sign-off', () => {
  const { visited, inst } = autopilot('invoice', { amount: 900, approval: 'approved' });
  assert.deepEqual(visited, ['capture']);
  assert.equal(inst.data.paid, true);
});

test('invoice: medium amounts go to the budget owner, large ones to the finance director', () => {
  assert.deepEqual(autopilot('invoice', { amount: 50_000, approval: 'approved' }).visited, ['capture', 'managerSign']);
  assert.deepEqual(autopilot('invoice', { amount: 900_000, approval: 'approved' }).visited, ['capture', 'cfoSign']);
});

test('invoice: a rejected invoice is never paid and skips the payment run', () => {
  const { inst } = autopilot('invoice', { amount: 50_000, approval: 'rejected' });
  assert.equal(inst.status, 'COMPLETED');
  assert.notEqual(inst.data.paid, true);
  assert.equal(inst.timers.length, 0);
});

test('onboarding: the three preparation branches all finish before the check-in', () => {
  const { visited } = autopilot('onboarding', { needsPlan: false });
  assert.equal(visited[0], 'profile');
  assert.deepEqual(visited.slice(1, 3).sort(), ['accounts', 'desk']);
  assert.equal(visited.at(-1), 'checkIn');
});

test('onboarding: a learning plan is only written when the manager asks for one', () => {
  assert.ok(autopilot('onboarding', { needsPlan: true }).visited.includes('learningPlan'));
  assert.ok(!autopilot('onboarding', { needsPlan: false }).visited.includes('learningPlan'));
});

test('leave: approval and rejection both close the request', () => {
  const ok = autopilot('leave', { approval: 'approved', days: 2 });
  const no = autopilot('leave', { approval: 'rejected', days: 2 });
  assert.equal(ok.inst.status, 'COMPLETED');
  assert.equal(no.inst.status, 'COMPLETED');
  assert.notDeepEqual(ok.inst.data, no.inst.data);
});

test('procurement: amounts above the limit go to finance', () => {
  assert.deepEqual(autopilot('procurement', { amount: 9000, approval: 'approved' }).visited, ['request', 'financeApproval']);
  assert.deepEqual(autopilot('procurement', { amount: 100, approval: 'approved' }).visited, ['request', 'managerApproval']);
});

test('every template has unique ids and a lane for each node', () => {
  for (const [name, make] of Object.entries(TEMPLATES)) {
    const m = make();
    const ids = [...m.nodes.map((n) => n.id), ...m.edges.map((e) => e.id)];
    assert.equal(new Set(ids).size, ids.length, name);
    const lanes = new Set(m.lanes.map((l) => l.id));
    for (const n of m.nodes) assert.ok(!n.laneId || lanes.has(n.laneId), `${name}:${n.id}`);
    assert.equal(m.layout.length, m.nodes.length, `${name} layout`);
  }
});
