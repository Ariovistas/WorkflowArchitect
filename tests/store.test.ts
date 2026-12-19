// Data file: schema migration, integrity checks, backup and restore, persistence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SCHEMA, Store, checkBackup, emptyState, makeBackup, migrate, stableJson, verifyState, type State } from '../src/server/store.js';
import { seedWith } from '../src/server/seed.js';
import { seedHistory } from '../src/cli/history.js';
import { T0, boot, claimComplete, publish } from './helpers.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'wa-store-'));
const seeded = () => { const s = emptyState(); seedWith('test-only-password')(s); return s; };

/** A state with one published version and one instance, built through the API. */
async function busyState(dir: string | null = null): Promise<State> {
  const b = await boot(dir);
  try {
    await publish(b);
    await b.ok('pat', 'POST', '/projects/p1/instances', { processId: 'pr1', input: { requester: 'Pat' } });
    await claimComplete(b, 'pat', { item: 'Desk', amount: 100 });
    return structuredClone(b.app.store.read()) as State;
  } finally { await b.app.close(); }
}

/** Turns a current state back into the beta 0.1 (schema 1) shape. */
function asSchema1(s: State): Record<string, unknown> {
  const old = structuredClone(s) as unknown as Record<string, unknown> & State;
  for (const i of old.instances) for (const e of i.events) { delete e.prev; delete e.hash; }
  for (const p of old.processes) delete (p as Partial<typeof p>).reviews;
  for (const m of old.memberships) delete (m as Partial<typeof m>).rev;
  for (const u of old.users) { delete (u as Partial<typeof u>).passwordHash; delete (u as Partial<typeof u>).status; }
  const legacy = old as unknown as Record<string, unknown>;
  delete legacy.sessions; delete legacy.scenarios; delete legacy.projectEvents; delete legacy.migrations;
  legacy.schema = 1;
  return legacy;
}

test('a fresh state is at the current schema and passes every check', () => {
  const s = seeded();
  assert.equal(s.schema, SCHEMA);
  assert.deepEqual(verifyState(s), []);
});

test('a beta 0.1 data file migrates and gains a verifiable event chain', async () => {
  const v1 = asSchema1(await busyState());
  const s = migrate(v1 as never, T0);
  assert.equal(s.schema, 2);
  assert.deepEqual(verifyState(s), []);
  assert.ok(s.instances[0].events.every((e) => typeof e.hash === 'string'));
  assert.deepEqual(s.migrations.map((m) => m.version), [1, 2]);
  assert.ok(s.users.every((u) => u.status === 'active'));
});

test('a data file from a newer build is refused rather than guessed at', () => {
  assert.throws(() => migrate({ schema: SCHEMA + 1 } as never, T0), /newer than this build/);
  assert.throws(() => migrate({ hello: 'world' } as never, T0), /not a WorkflowArchitect data file/);
});

test('opening a schema 1 folder migrates it on load and keeps a backup of the original', async () => {
  const dir = tmp();
  writeFileSync(join(dir, 'workflowarchitect.json'), JSON.stringify(asSchema1(await busyState())));
  const store = new Store(dir, () => assert.fail('must not seed an existing folder'), T0);
  assert.equal(store.loadedSchema, 1);
  assert.equal(store.migratedOnLoad, true);
  assert.ok(existsSync(join(dir, 'workflowarchitect.json.schema1.bak')));
  assert.equal(JSON.parse(readFileSync(join(dir, 'workflowarchitect.json'), 'utf8')).schema, 2);
});

test('the data file is written with owner-only permissions', async () => {
  const dir = tmp();
  await busyState(dir);
  const mode = statSync(join(dir, 'workflowarchitect.json')).mode & 0o777;
  if (process.platform !== 'win32') assert.equal(mode, 0o600);
});

test('state survives a restart', async () => {
  const dir = tmp();
  const before = await busyState(dir);
  const b = await boot(dir);
  try {
    const inst = await b.ok('obs', 'GET', '/projects/p1/instances/i1');
    assert.equal(inst.seq, before.instances[0].seq);
  } finally { await b.app.close(); }
});

test('integrity checks catch a missing project, an edited model and a broken chain', async () => {
  const s = await busyState();
  const a = structuredClone(s); a.memberships.push({ projectId: 'p404', userId: 'ana', role: 'admin', rev: 1 });
  assert.ok(verifyState(a).some((i) => i.code === 'fk_membership_project'));
  const b = structuredClone(s); b.processes[0].versions[0].model.edges[2].id = 'tampered';
  assert.ok(verifyState(b).some((i) => i.code === 'revision_digest'));
  const c = structuredClone(s); c.instances[0].events[0].actor = 'mallory';
  assert.ok(verifyState(c).some((i) => i.code === 'event_chain'));
  const d = structuredClone(s); d.instances[0].semanticHash = 'sha256:00';
  assert.ok(verifyState(d).some((i) => i.code === 'instance_digest'));
});

test('a backup leaves out sessions and verifies', async () => {
  const s = await busyState();
  s.sessions.push({ idHash: 'x'.repeat(64), userId: 'ana', csrf: 'c', createdAt: T0, expiresAt: T0 + 1 });
  const bk = makeBackup(s, T0);
  assert.equal(bk.state.sessions.length, 0);
  assert.equal(bk.counts.instances, 1);
  const r = checkBackup(structuredClone(bk), T0);
  assert.equal(r.ok, true, JSON.stringify(r.issues));
});

test('an edited backup fails its checksum; a re-checksummed edit fails the deeper checks', async () => {
  const bk = makeBackup(await busyState(), T0);
  const edited = structuredClone(bk);
  edited.state.instances[0].events[0].actor = 'mallory';
  assert.equal(checkBackup(edited, T0).issues[0].code, 'checksum');
  edited.stateSha256 = (await import('../src/core/index.js')).sha256Hex(stableJson(edited.state));
  const r = checkBackup(edited, T0);
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => i.code === 'event_chain'));
});

test('something that is not a backup is refused', () => {
  assert.equal(checkBackup({ hello: 1 } as never, T0).issues[0].code, 'format');
});

test('stableJson sorts keys and keeps fractions', () => {
  assert.equal(stableJson({ b: 0.5, a: { d: 1, c: [2, 1] } }), '{"a":{"c":[2,1],"d":1},"b":0.5}');
});

test('the synthetic history covers two weeks, every process and a revised version', async () => {
  const dir = join(tmp(), 'history');
  const sum = await seedHistory({ dataDir: dir, demoPassword: 'test-only-password', start: T0, quiet: true });
  assert.ok(sum.instances > 40, JSON.stringify(sum));
  const store = new Store(dir, () => assert.fail('already seeded'), T0);
  const s = store.read();
  assert.deepEqual(verifyState(s as State), []);
  assert.equal(s.processes.find((p) => p.id === 'pr1')!.versions.length, 2);
  assert.ok(s.processes.find((p) => p.id === 'pr1')!.reviews.some((r) => r.decision === 'changes_requested'));
  for (const id of ['pr2', 'pr3', 'pr4']) assert.ok(s.instances.some((i) => i.processId === id), id);
  const statuses = new Set(s.instances.map((i) => i.status));
  for (const st of ['COMPLETED', 'RUNNING', 'PAUSED', 'CANCELLED']) assert.ok(statuses.has(st as never), st);
  assert.ok(s.instances.some((i) => i.events.some((e) => e.kind === 'task_reassigned')));
  assert.equal(s.scenarios.length, 2);
  assert.ok(s.simulations.length >= 2);
});

test('the synthetic history is the same every time for the same seed', async () => {
  const a = await seedHistory({ dataDir: join(tmp(), 'a'), demoPassword: 'test-only-password', start: T0, quiet: true });
  const b = await seedHistory({ dataDir: join(tmp(), 'b'), demoPassword: 'test-only-password', start: T0, quiet: true });
  assert.deepEqual(a, b);
});
