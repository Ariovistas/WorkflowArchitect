import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare, compile, procurementModel, procurementScenario, simulate, singleTaskModel, ScenarioError, type Scenario } from '../src/core/index.js';

const MIN = 60_000;
const fixedClock = () => 0;

test('hand-computed queue: one clerk, three cases, five-minute tasks', () => {
  const r = compile(singleTaskModel());
  assert.ok(r.ir);
  const s: Scenario = {
    name: 'oracle', seed: 1, replications: 1, horizonMs: 15 * MIN,
    arrivals: { kind: 'explicit', timesMs: [0, 2 * MIN, 4 * MIN] },
    capacities: { clerk: 1 }, durations: { work: { kind: 'constant', ms: 5 * MIN } }, branchWeights: {},
  };
  const out = simulate(r.ir, s, fixedClock);
  const rep = out.replications[0];
  assert.equal(rep.completed, 3);
  assert.equal(rep.unfinished, 0);
  assert.deepEqual(rep.cycleTimesMs, [5 * MIN, 8 * MIN, 11 * MIN]);
  const clerk = rep.roles.find((x) => x.role === 'clerk')!;
  assert.equal(clerk.meanWaitMs, 3 * MIN);
  assert.equal(clerk.p95WaitMs, 6 * MIN);
  assert.equal(clerk.utilization, 1);
});

test('cases still running at the horizon are counted as unfinished, not dropped', () => {
  const r = compile(singleTaskModel());
  const s: Scenario = {
    name: 'cut', seed: 1, replications: 1, horizonMs: 7 * MIN,
    arrivals: { kind: 'explicit', timesMs: [0, 2 * MIN, 4 * MIN] },
    capacities: { clerk: 1 }, durations: { work: { kind: 'constant', ms: 5 * MIN } }, branchWeights: {},
  };
  const rep = simulate(r.ir!, s, fixedClock).replications[0];
  assert.equal(rep.completed, 1);
  assert.equal(rep.unfinished, 2);
});

test('same seed gives the same result; more managers shorten the manager queue', () => {
  const ir = compile(procurementModel()).ir!;
  const a1 = simulate(ir, procurementScenario(1), fixedClock);
  const a2 = simulate(ir, procurementScenario(1), fixedClock);
  assert.deepEqual(a1.replications.map((r) => r.traceDigest), a2.replications.map((r) => r.traceDigest));
  const b = simulate(ir, procurementScenario(2), fixedClock);
  const wait = (x: typeof a1) => x.summary.roles.find((r) => r.role === 'manager')!.meanWaitMs!;
  assert.ok(wait(b) < wait(a1), `manager wait ${wait(b)} should be below ${wait(a1)}`);
  const finance = (x: typeof a1) => x.summary.roles.find((r) => r.role === 'finance')!.meanWaitMs;
  assert.equal(finance(a1), finance(b), 'paired streams: the unchanged finance queue sees the same cases');
  const c = compare(a1, b);
  assert.equal(c.paired, true);
  const row = c.rows.find((x) => x.metric === 'manager mean wait (ms)')!;
  assert.ok(row.meanDiff! < 0);
});

test('invalid scenarios are refused with a reason', () => {
  const ir = compile(procurementModel()).ir!;
  const bad = { ...procurementScenario(1), capacities: { requester: 1, manager: 0, finance: 1 } };
  assert.throws(() => simulate(ir, bad, fixedClock), ScenarioError);
  const tooMany = { ...procurementScenario(1), replications: 99 };
  assert.throws(() => simulate(ir, tooMany, fixedClock), ScenarioError);
});
