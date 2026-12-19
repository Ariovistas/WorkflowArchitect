import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/server/app.js';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const T0 = Date.UTC(2026, 0, 5, 9, 0, 0);

async function boot(dataDir: string | null = null, clock = { t: T0 }) {
  const app = createApp({ dataDir, now: () => clock.t, timerIntervalMs: 0, auth: 'header' });
  await new Promise<void>((done) => app.server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const call = async (user: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<[number, Json]> => {
    const res = await fetch(origin + '/api/v1' + path, {
      method, headers: { 'X-Demo-User': user, 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    try { return [res.status, JSON.parse(text)]; } catch { return [res.status, text]; }
  };
  return { app, call, origin, clock };
}

const P = '/projects/p1/processes/pr1';

async function publish(call: Awaited<ReturnType<typeof boot>>['call']) {
  const [, v] = await call('ana', 'POST', `${P}/validate`);
  const [s, r] = await call('rui', 'POST', `${P}/publish`, { draftRev: v.draftRev, semanticHash: v.semanticHash });
  assert.equal(s, 201, JSON.stringify(r));
}

async function claimComplete(call: Awaited<ReturnType<typeof boot>>['call'], user: string, values: Record<string, unknown>) {
  const [, tasks] = await call(user, 'GET', '/projects/p1/tasks?mine=1');
  assert.equal(tasks.length, 1, `${user} should have one task`);
  const t = tasks[0];
  const [s1, c] = await call(user, 'POST', `/projects/p1/tasks/${t.id}/claim`, { rowVersion: t.rowVersion });
  assert.equal(s1, 200, JSON.stringify(c));
  const [s2, d] = await call(user, 'POST', `/projects/p1/tasks/${t.id}/complete`, { rowVersion: c.task.rowVersion, values });
  assert.equal(s2, 200, JSON.stringify(d));
  return d;
}

test('draft saves are compare-and-swap; publishing needs a second person and the validated digest', async () => {
  const { app, call } = await boot();
  try {
    const [, draft] = await call('ana', 'GET', `${P}/draft`);
    const [s428] = await call('ana', 'PUT', `${P}/draft`, { model: draft.model });
    assert.equal(s428, 428);
    const [s200, saved] = await call('ana', 'PUT', `${P}/draft`, { model: draft.model }, { 'If-Match': `"${draft.rev}"` });
    assert.equal(s200, 200);
    const [s409, stale] = await call('ana', 'PUT', `${P}/draft`, { model: draft.model }, { 'If-Match': `"${draft.rev}"` });
    assert.equal(s409, 409);
    assert.equal(stale.code, 'stale_draft');
    assert.equal(stale.details[0].currentRev, saved.rev);

    const [, v] = await call('ana', 'POST', `${P}/validate`);
    assert.equal(v.ok, true);
    const [s403, self] = await call('ana', 'POST', `${P}/publish`, { draftRev: v.draftRev, semanticHash: v.semanticHash });
    assert.equal(s403, 403);
    assert.equal(self.code, 'self_review');
    const [sWrong] = await call('rui', 'POST', `${P}/publish`, { draftRev: v.draftRev, semanticHash: 'sha256:' + '0'.repeat(64) });
    assert.equal(sWrong, 409);
    const [sOk, pub] = await call('rui', 'POST', `${P}/publish`, { draftRev: v.draftRev, semanticHash: v.semanticHash });
    assert.equal(sOk, 201);
    assert.equal(pub.version, 1);
    const [sObs] = await call('obs', 'PUT', `${P}/draft`, { model: draft.model }, { 'If-Match': `"${saved.rev}"` });
    assert.equal(sObs, 403);
  } finally { await app.close(); }
});

test('projects are isolated: non-members get 404, and other origins cannot write', async () => {
  const { app, call, origin } = await boot();
  try {
    const [s, p] = await call('pat', 'POST', '/projects', { name: 'Private' });
    assert.equal(s, 201);
    const [s404, e] = await call('rui', 'GET', `/projects/${p.id}/processes`);
    assert.equal(s404, 404);
    assert.equal(e.code, 'not_found');
    const [sAna] = await call('ana', 'GET', `/projects/${p.id}/processes`);
    assert.equal(sAna, 404, 'admin of p1 is not a member of a project pat created');
    const res = await fetch(origin + '/api/v1/projects', {
      method: 'POST', headers: { 'X-Demo-User': 'ana', 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: '{"name":"x"}',
    });
    assert.equal(res.status, 403);
    const [sNoUser] = await call('nobody', 'GET', '/projects');
    assert.equal(sNoUser, 401);
  } finally { await app.close(); }
});

test('a case runs end to end over HTTP, with idempotent starts', async () => {
  const { app, call, clock } = await boot();
  try {
    await publish(call);
    const key = { 'Idempotency-Key': 'start-1' };
    const [s1, i1] = await call('pat', 'POST', '/projects/p1/instances', { processId: 'pr1', input: { requester: 'pat' } }, key);
    assert.equal(s1, 201);
    const [s2, again] = await call('pat', 'POST', '/projects/p1/instances', { processId: 'pr1', input: { requester: 'pat' } }, key);
    assert.equal(s2, 201);
    assert.equal(again.id, i1.id, 'replay returns the same case');
    const [s3, conflict] = await call('pat', 'POST', '/projects/p1/instances', { processId: 'pr1', input: { requester: 'other' } }, key);
    assert.equal(s3, 409);
    assert.equal(conflict.code, 'key_conflict');
    const [, list] = await call('ana', 'GET', '/projects/p1/instances');
    assert.equal(list.length, 1);

    await claimComplete(call, 'pat', { item: 'Monitor', amount: 400 });
    await claimComplete(call, 'mo', { approval: 'approved' });
    clock.t += 61_000;
    assert.equal(await app.tick(), 1);
    const [, done] = await call('ana', 'GET', `/projects/p1/instances/${i1.id}`);
    assert.equal(done.status, 'COMPLETED');
    assert.equal(done.data.approvedAmount, 400);
  } finally { await app.close(); }
});

test('state survives a restart and an overdue timer fires once afterwards', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-test-'));
  const clock = { t: T0 };
  try {
    const first = await boot(dir, clock);
    await publish(first.call);
    const [, inst] = await first.call('pat', 'POST', '/projects/p1/instances', { processId: 'pr1', input: { requester: 'pat' } });
    await claimComplete(first.call, 'pat', { item: 'Phone', amount: 700 });
    await claimComplete(first.call, 'mo', { approval: 'approved' });
    await first.app.close();
    if (process.platform !== 'win32') assert.equal(statSync(join(dir, 'workflowarchitect.json')).mode & 0o777, 0o600);

    clock.t += 10 * 60_000; // the server was down when the timer came due
    const second = await boot(dir, clock);
    try {
      assert.equal(await second.app.tick(), 1);
      assert.equal(await second.app.tick(), 0);
      const [, d] = await second.call('ana', 'GET', `/projects/p1/instances/${inst.id}`);
      assert.equal(d.status, 'COMPLETED');
      assert.equal(d.events.filter((e: Json) => e.kind === 'timer_fired').length, 1);
    } finally { await second.app.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('operators pause, resume and cancel with stale-view protection', async () => {
  const { app, call } = await boot();
  try {
    await publish(call);
    const [, inst] = await call('pat', 'POST', '/projects/p1/instances', { processId: 'pr1', input: { requester: 'pat' } });
    const [sPat] = await call('pat', 'POST', `/projects/p1/instances/${inst.id}/commands`, { kind: 'pause', expectedSeq: inst.seq });
    assert.equal(sPat, 403);
    const [, paused] = await call('ana', 'POST', `/projects/p1/instances/${inst.id}/commands`, { kind: 'pause', expectedSeq: inst.seq });
    assert.equal(paused.status, 'PAUSED');
    const [sStale, stale] = await call('ana', 'POST', `/projects/p1/instances/${inst.id}/commands`, { kind: 'resume', expectedSeq: inst.seq });
    assert.equal(sStale, 409);
    assert.equal(stale.code, 'stale_instance');
    const [, cancelled] = await call('ana', 'POST', `/projects/p1/instances/${inst.id}/commands`, { kind: 'cancel', expectedSeq: paused.seq, reason: 'test' });
    assert.equal(cancelled.status, 'CANCELLED');
  } finally { await app.close(); }
});

test('simulations run on the server and compare as a pair', async () => {
  const { app, call } = await boot();
  try {
    const [sa, a] = await call('ana', 'POST', '/projects/p1/simulations', { processId: 'pr1', scenario: { replications: 2 } });
    assert.equal(sa, 201, JSON.stringify(a));
    const [, b] = await call('ana', 'POST', '/projects/p1/simulations', { processId: 'pr1', scenario: { replications: 2, capacities: { requester: 10, manager: 2, finance: 1 } } });
    const [sc, cmp] = await call('ana', 'GET', `/projects/p1/simulations/compare?left=${a.id}&right=${b.id}`);
    assert.equal(sc, 200);
    assert.equal(cmp.paired, true);
    const [sBad, bad] = await call('ana', 'POST', '/projects/p1/simulations', { processId: 'pr1', scenario: { replications: 0 } });
    assert.equal(sBad, 422);
    assert.equal(bad.code, 'invalid_scenario');
  } finally { await app.close(); }
});
