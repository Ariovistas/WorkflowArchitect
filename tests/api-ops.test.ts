// Imports, scenarios, simulations, execution, reports, live events and metrics through the API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PR1, boot, claimComplete, publish, signIn, type Booted, type Json } from './helpers.js';
import { procurementScenario } from '../src/core/index.js';

async function withApp(fn: (b: Booted) => Promise<void>, extra = {}) {
  const b = await boot(null, undefined, extra);
  try { await fn(b); } finally { await b.app.close(); }
}
const sample = (f: string) => readFileSync(join(process.cwd(), 'samples', 'bpmn', f), 'utf8');
const start = (b: Booted, input = { requester: 'Pat' }, headers: Record<string, string> = {}) => b.ok('pat', 'POST', '/projects/p1/instances', { processId: 'pr1', input }, headers);

test('import: a clean file becomes a new draft with its provenance', () => withApp(async (b) => {
  const r = await b.ok('ana', 'POST', '/projects/p1/imports', { xml: sample('leave-request.bpmn'), name: 'Imported leave' });
  assert.equal(r.ok, true);
  const list = await b.ok('ana', 'GET', '/projects/p1/processes');
  const p = list.find((x: Json) => x.id === r.id);
  assert.equal(p.name, 'Imported leave');
  assert.equal(p.importedFrom.format, 'bpmn');
  assert.equal(p.latestVersion, null, 'an import is a draft, never published');
}));

test('import: a rejected file saves nothing and explains why', () => withApp(async (b) => {
  const before = (await b.ok('ana', 'GET', '/projects/p1/processes')).length;
  const [s, e] = await b.call('ana', 'POST', '/projects/p1/imports', { xml: sample('partner-expense-claim.bpmn') });
  assert.equal(s, 422);
  assert.equal(e.code, 'import_rejected');
  assert.ok(e.diagnostics.some((d: Json) => d.code === 'unmapped_condition'));
  assert.equal((await b.ok('ana', 'GET', '/projects/p1/processes')).length, before);
}));

test('import: a dry run previews without saving', () => withApp(async (b) => {
  const before = (await b.ok('ana', 'GET', '/projects/p1/processes')).length;
  const r = await b.ok('ana', 'POST', '/projects/p1/imports', { xml: sample('partner-expense-claim.bpmn'), mapConditionText: true, dryRun: true });
  assert.ok(r.preview.nodes > 0);
  assert.equal((await b.ok('ana', 'GET', '/projects/p1/processes')).length, before);
}));

test('import: only designers may import, and an empty body is refused', () => withApp(async (b) => {
  assert.equal((await b.call('pat', 'POST', '/projects/p1/imports', { xml: sample('leave-request.bpmn') }))[0], 403);
  assert.equal((await b.call('ana', 'POST', '/projects/p1/imports', {}))[0], 400);
}));

test('import: an exported version re-imports with the same digest', () => withApp(async (b) => {
  const pub = await publish(b);
  const res = await b.raw('/projects/p1/processes/pr1/export?format=bpmn&version=1', { headers: { 'X-Demo-User': 'ana' } });
  const r = await b.ok('ana', 'POST', '/projects/p1/imports', { xml: await res.text() });
  assert.equal(r.compile.semanticHash, pub.semanticHash);
}));

test('scenarios: saved, listed per process, validated and deleted', () => withApp(async (b) => {
  const sc = await b.ok('ana', 'POST', '/projects/p1/scenarios', { processId: 'pr1', name: 'Busy week', scenario: procurementScenario(2) });
  assert.equal(sc.scenario.capacities.manager, 2);
  assert.equal((await b.ok('obs', 'GET', '/projects/p1/scenarios?processId=pr1')).length, 1);
  assert.equal((await b.ok('obs', 'GET', '/projects/p1/scenarios?processId=pr2')).length, 0);
  const bad = procurementScenario(1);
  bad.capacities.manager = 0;
  const [s, e] = await b.call('ana', 'POST', '/projects/p1/scenarios', { processId: 'pr1', name: 'Broken', scenario: bad });
  assert.equal(s, 422);
  assert.equal(e.code, 'invalid_scenario');
  assert.equal((await b.call('obs', 'DELETE', `/projects/p1/scenarios/${sc.id}`))[0], 403);
  await b.ok('ana', 'DELETE', `/projects/p1/scenarios/${sc.id}`);
  assert.equal((await b.call('ana', 'DELETE', `/projects/p1/scenarios/${sc.id}`))[0], 404);
}));

test('simulations: a saved scenario runs, is listed and gives a histogram', () => withApp(async (b) => {
  const sc = await b.ok('ana', 'POST', '/projects/p1/scenarios', { processId: 'pr1', name: 'One manager', scenario: procurementScenario(1) });
  const sim = await b.ok('ana', 'POST', '/projects/p1/simulations', { processId: 'pr1', scenarioId: sc.id });
  assert.equal(sim.result.scenario.name, 'One manager');
  const list = await b.ok('obs', 'GET', '/projects/p1/simulations');
  assert.equal(list[0].scenarioId, sc.id);
  const h = await b.ok('obs', 'GET', `/projects/p1/simulations/${sim.id}/histogram`);
  const total = h.histogram.bins.reduce((a: number, x: Json) => a + x.count, 0) + h.histogram.overflow;
  assert.equal(total, h.cycle.count);
  assert.match(h.note, /modeled/i);
}));

test('simulations: a scenario from another process is refused', () => withApp(async (b) => {
  const sc = await b.ok('ana', 'POST', '/projects/p2/scenarios', { processId: 'pr3', name: 'Onboarding' });
  assert.equal((await b.call('ana', 'POST', '/projects/p1/simulations', { processId: 'pr1', scenarioId: sc.id }))[0], 404);
}));

test('simulations: paired comparison and its CSV', () => withApp(async (b) => {
  const a = await b.ok('ana', 'POST', '/projects/p1/simulations', { processId: 'pr1', scenario: procurementScenario(1) });
  const c = await b.ok('ana', 'POST', '/projects/p1/simulations', { processId: 'pr1', scenario: procurementScenario(2) });
  const cmp = await b.ok('obs', 'GET', `/projects/p1/simulations/compare?left=${a.id}&right=${c.id}`);
  assert.equal(cmp.paired, true);
  const res = await b.raw(`/projects/p1/simulations/compare.csv?left=${a.id}&right=${c.id}`, { headers: { 'X-Demo-User': 'obs' } });
  assert.match(res.headers.get('content-type') ?? '', /text\/csv/);
  const text = await res.text();
  assert.ok(text.startsWith('metric,left_mean,right_mean'));
  assert.equal(text.trimEnd().split('\r\n').length, cmp.rows.length + 1);
  assert.equal((await b.call('obs', 'GET', `/projects/p1/simulations/compare?left=${a.id}&right=nope`))[0], 404);
}));

test('simulations: a published version can be simulated by number', () => withApp(async (b) => {
  await publish(b);
  const sim = await b.ok('ana', 'POST', '/projects/p1/simulations', { processId: 'pr1', version: 1, scenario: procurementScenario(1) });
  assert.equal(sim.source, 'version 1');
  assert.equal((await b.call('ana', 'POST', '/projects/p1/simulations', { processId: 'pr1', version: 4 }))[0], 404);
}));

test('instances: starting before publishing is refused', () => withApp(async (b) => {
  const [s, e] = await b.call('pat', 'POST', '/projects/p1/instances', { processId: 'pr1', input: { requester: 'Pat' } });
  assert.equal(s, 409);
  assert.equal(e.code, 'not_published');
}));

test('instances: bad input is refused with a clear code', () => withApp(async (b) => {
  await publish(b);
  assert.equal((await b.call('pat', 'POST', '/projects/p1/instances', { processId: 'pr1', input: {} }))[1].code, 'missing_input');
  assert.equal((await b.call('pat', 'POST', '/projects/p1/instances', { processId: 'pr1', input: { requester: 'Pat', amount: 5 } }))[1].code, 'unknown_input');
  assert.equal((await b.call('pat', 'POST', '/projects/p1/instances', { processId: 'pr1', input: { requester: 42 } }))[1].code, 'invalid_input');
}));

test('instances: an idempotency key returns the first result and refuses a different body', () => withApp(async (b) => {
  await publish(b);
  const one = await start(b, { requester: 'Pat' }, { 'Idempotency-Key': 'k-1' });
  const two = await start(b, { requester: 'Pat' }, { 'Idempotency-Key': 'k-1' });
  assert.equal(one.id, two.id);
  const [s, e] = await b.call('pat', 'POST', '/projects/p1/instances', { processId: 'pr1', input: { requester: 'Someone else' } }, { 'Idempotency-Key': 'k-1' });
  assert.equal(s, 409);
  assert.equal(e.code, 'key_conflict');
}));

test('instances: list pages with a cursor and reports the total', () => withApp(async (b) => {
  await publish(b);
  for (let i = 0; i < 7; i++) { await start(b); b.clock.t += 1000; }
  const seen: string[] = [];
  let cursor = '';
  for (let page = 0; page < 5; page++) {
    const [, rows, h] = await b.call('obs', 'GET', `/projects/p1/instances?limit=3${cursor ? `&cursor=${cursor}` : ''}`);
    assert.equal(h.get('x-total-count'), '7');
    seen.push(...rows.map((r: Json) => r.id));
    cursor = h.get('x-next-cursor') ?? '';
    if (!cursor) break;
  }
  assert.equal(seen.length, 7);
  assert.equal(new Set(seen).size, 7);
  assert.equal(seen[0], 'i7', 'newest first');
  assert.equal((await b.call('obs', 'GET', '/projects/p1/instances?cursor=%%%'))[0], 400);
}));

test('instances: filter by status', () => withApp(async (b) => {
  await publish(b);
  const one = await start(b);
  await start(b);
  await b.ok('ana', 'POST', `/projects/p1/instances/${one.id}/commands`, { kind: 'cancel', reason: 'test' });
  assert.deepEqual((await b.ok('obs', 'GET', '/projects/p1/instances?status=CANCELLED')).map((x: Json) => x.id), [one.id]);
  assert.equal((await b.ok('obs', 'GET', '/projects/p1/instances?status=RUNNING')).length, 1);
}));

test('instances: events after a sequence number, and an audit of the chain', () => withApp(async (b) => {
  await publish(b);
  const inst = await start(b);
  const all = await b.ok('obs', 'GET', `/projects/p1/instances/${inst.id}/events`);
  const later = await b.ok('obs', 'GET', `/projects/p1/instances/${inst.id}/events?after=1`);
  assert.equal(later.events.length, all.events.length - 1);
  const audit = await b.ok('obs', 'GET', `/projects/p1/instances/${inst.id}/audit`);
  assert.equal(audit.chain.ok, true);
  assert.equal(audit.versionMatches, true);
}));

test('commands: only admins pause, resume and cancel', () => withApp(async (b) => {
  await publish(b);
  const inst = await start(b);
  assert.equal((await b.call('pat', 'POST', `/projects/p1/instances/${inst.id}/commands`, { kind: 'pause' }))[0], 403);
  assert.equal((await b.call('ana', 'POST', `/projects/p1/instances/${inst.id}/commands`, { kind: 'explode' }))[0], 400);
  const paused = await b.ok('ana', 'POST', `/projects/p1/instances/${inst.id}/commands`, { kind: 'pause', reason: 'check' });
  assert.equal(paused.status, 'PAUSED');
}));

test('tasks: people see their own work list; observers can see everything', () => withApp(async (b) => {
  await publish(b);
  await start(b);
  assert.equal((await b.ok('pat', 'GET', '/projects/p1/tasks?mine=1')).length, 1);
  assert.equal((await b.ok('mo', 'GET', '/projects/p1/tasks?mine=1')).length, 0);
  assert.equal((await b.ok('obs', 'GET', '/projects/p1/tasks?scope=all')).length, 1);
  assert.equal((await b.ok('mo', 'GET', '/projects/p1/tasks?scope=all')).length, 0, 'participants never see other people\'s work');
}));

test('tasks: a stale row version is refused', () => withApp(async (b) => {
  await publish(b);
  await start(b);
  const [t] = await b.ok('pat', 'GET', '/projects/p1/tasks?mine=1');
  await b.ok('pat', 'POST', `/projects/p1/tasks/${t.id}/claim`, { rowVersion: t.rowVersion });
  const [s, e] = await b.call('pat', 'POST', `/projects/p1/tasks/${t.id}/release`, { rowVersion: t.rowVersion });
  assert.equal(s, 409);
  assert.equal(e.code, 'stale_task');
}));

test('tasks: reassignment is admin only and the target must be a member', () => withApp(async (b) => {
  await publish(b);
  await start(b);
  await claimComplete(b, 'pat', { item: 'Desk', amount: 100 });
  const [t] = await b.ok('mo', 'GET', '/projects/p1/tasks?mine=1');
  assert.equal((await b.call('mo', 'POST', `/projects/p1/tasks/${t.id}/reassign`, { to: 'lee', reason: 'x' }))[0], 403);
  const [s, e] = await b.call('ana', 'POST', `/projects/p1/tasks/${t.id}/reassign`, { to: 'ivo', reason: 'x' });
  assert.equal(s, 422);
  assert.equal(e.code, 'ineligible_assignee');
  const moved = await b.ok('ana', 'POST', `/projects/p1/tasks/${t.id}/reassign`, { to: 'lee', reason: 'Mo is away' });
  assert.equal(moved.task.assignee, 'lee');
  assert.equal((await b.ok('lee', 'GET', '/projects/p1/tasks?mine=1')).length, 1);
}));

test('reports: observed report and CSVs reflect finished work', () => withApp(async (b) => {
  await publish(b);
  await start(b);
  b.clock.t += 5 * 60_000;
  await claimComplete(b, 'pat', { item: 'Desk', amount: 100 });
  b.clock.t += 5 * 60_000;
  await claimComplete(b, 'mo', { approval: 'rejected' });
  const rep = await b.ok('obs', 'GET', '/projects/p1/reports/observed?processId=pr1');
  assert.equal(rep.counts.COMPLETED, 1);
  const res = await b.raw('/projects/p1/reports/tasks.csv', { headers: { 'X-Demo-User': 'obs' } });
  assert.match(res.headers.get('content-disposition') ?? '', /attachment/);
  const lines = (await res.text()).trimEnd().split('\r\n');
  assert.equal(lines.length, 3);
  assert.ok(lines[0].startsWith('task_id,instance_id'));
  const inst = await (await b.raw('/projects/p1/reports/instances.csv', { headers: { 'X-Demo-User': 'obs' } })).text();
  assert.match(inst, /COMPLETED/);
  assert.ok(!inst.includes('Desk'), 'data values never leave in reports');
}));

test('reports: a formula typed into a label is neutralised in the CSV', () => withApp(async (b) => {
  const [, draft] = await b.call('ana', 'GET', `${PR1}/draft`);
  draft.model.nodes.find((n: Json) => n.id === 'request').label = '=HYPERLINK("x")';
  await b.ok('ana', 'PUT', `${PR1}/draft`, { model: draft.model }, { 'If-Match': `"${draft.rev}"` });
  await publish(b);
  await start(b);
  const text = await (await b.raw('/projects/p1/reports/tasks.csv', { headers: { 'X-Demo-User': 'obs' } })).text();
  assert.ok(text.includes(`"'=HYPERLINK(""x"")"`), text);
}));

test('audit: the project audit verifies every chain and every published version', () => withApp(async (b) => {
  await publish(b);
  await start(b);
  const a = await b.ok('obs', 'GET', '/projects/p1/audit');
  assert.equal(a.ok, true);
  assert.equal(a.instances.length, 1);
  assert.equal(a.processes.find((p: Json) => p.id === 'pr1').versions[0].recompiles, true);
}));

test('activity: project events page in order and report gaps', () => withApp(async (b) => {
  await publish(b);
  await start(b);
  const all = await b.ok('obs', 'GET', '/projects/p1/events');
  assert.ok(all.events.length >= 2);
  assert.equal(all.head, all.events.at(-1).seq);
  const kinds = all.events.map((e: Json) => e.kind);
  assert.ok(kinds.includes('process.published'));
  assert.ok(kinds.includes('instance.started'));
  const after = await b.ok('obs', 'GET', `/projects/p1/events?after=${all.head}`);
  assert.equal(after.events.length, 0);
  assert.equal(after.gap, false);
}));

async function readStream(origin: string, cookie: string, path: string, until: (frames: string[]) => boolean, headers: Record<string, string> = {}) {
  const ac = new AbortController();
  const res = await fetch(origin + '/api/v1' + path, { headers: { Cookie: cookie, ...headers }, signal: ac.signal });
  const frames: string[] = [];
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const deadline = Date.now() + 3000;
  while (!until(frames) && Date.now() < deadline) {
    const { value, done } = await Promise.race([reader.read(), new Promise<{ value: undefined; done: true }>((r) => setTimeout(() => r({ value: undefined, done: true }), 200))]);
    if (value) buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n\n')) >= 0) { frames.push(buf.slice(0, i)); buf = buf.slice(i + 2); }
    if (done && !value) continue;
  }
  ac.abort();
  return { status: res.status, type: res.headers.get('content-type'), frames };
}

test('live stream: sends changes as they commit and resumes from Last-Event-ID', () => withApp(async (b) => {
  const s = await signIn(b.origin, 'obs');
  const pending = readStream(b.origin, s.cookie, '/projects/p1/stream', (f) => f.filter((x) => x.includes('event: change')).length >= 2);
  await new Promise((r) => setTimeout(r, 100));
  await publish(b);
  await start(b);
  const r = await pending;
  assert.equal(r.status, 200);
  assert.match(r.type ?? '', /text\/event-stream/);
  const changes = r.frames.filter((x) => x.includes('event: change'));
  assert.ok(changes.length >= 2);
  const firstId = Number(/id: (\d+)/.exec(changes[0])![1]);
  const resumed = await readStream(b.origin, s.cookie, '/projects/p1/stream', (f) => f.some((x) => x.includes('event: change')), { 'Last-Event-ID': String(firstId) });
  const ids = resumed.frames.filter((x) => x.includes('event: change')).map((x) => Number(/id: (\d+)/.exec(x)![1]));
  assert.ok(ids.length >= 1);
  assert.ok(ids.every((id) => id > firstId));
}));

test('live stream: removing a member ends their stream', () => withApp(async (b) => {
  const s = await signIn(b.origin, 'obs');
  const pending = readStream(b.origin, s.cookie, '/projects/p1/stream', (f) => f.some((x) => x.includes('event: revoked')));
  await new Promise((r) => setTimeout(r, 100));
  await b.ok('ana', 'DELETE', '/projects/p1/members/obs');
  const r = await pending;
  assert.ok(r.frames.some((x) => x.includes('event: revoked')));
}, { auth: 'header' }));

test('live stream: at most five open streams per person', () => withApp(async (b) => {
  const s = await signIn(b.origin, 'obs');
  const acs: AbortController[] = [];
  try {
    for (let i = 0; i < 5; i++) {
      const ac = new AbortController();
      acs.push(ac);
      const res = await fetch(b.origin + '/api/v1/projects/p1/stream', { headers: { Cookie: s.cookie }, signal: ac.signal });
      assert.equal(res.status, 200);
    }
    const sixth = await fetch(b.origin + '/api/v1/projects/p1/stream', { headers: { Cookie: s.cookie } });
    assert.equal(sixth.status, 429);
  } finally { for (const ac of acs) ac.abort(); }
}, { auth: 'session' }));

test('metrics: Prometheus text with request, login and instance counters', () => withApp(async (b) => {
  await publish(b);
  await start(b);
  await signIn(b.origin, 'ana', 'wrong-password-here');
  const text = await (await b.raw('/metrics')).text();
  assert.match(text, /# TYPE workflowarchitect_http_requests_total counter/);
  assert.match(text, /workflowarchitect_instances_started_total 1/);
  assert.match(text, /workflowarchitect_login_total\{outcome="failed"\} 1/);
  assert.match(text, /workflowarchitect_http_request_ms_bucket/);
}));

test('the timer worker fires due timers and reports them', () => withApp(async (b) => {
  await publish(b);
  await start(b);
  await claimComplete(b, 'pat', { item: 'Desk', amount: 100 });
  await claimComplete(b, 'mo', { approval: 'approved' });
  assert.equal(await b.app.tick(), 0);
  b.clock.t += 61_000;
  assert.equal(await b.app.tick(), 1);
  assert.equal((await b.ok('obs', 'GET', '/projects/p1/instances/i1')).status, 'COMPLETED');
}));

test('a structured log line is written for every API request', async () => {
  const lines: Json[] = [];
  const b = await boot(null, undefined, { log: (l: Json) => lines.push(l) });
  try {
    await b.call('ana', 'GET', '/projects');
    const line = lines.find((l) => l.route === '/api/v1/projects' || String(l.route).endsWith('/projects'));
    assert.ok(line, JSON.stringify(lines));
    assert.equal(line.status, 200);
    assert.equal(line.user, 'ana');
    assert.equal(typeof line.ms, 'number');
    assert.ok(!JSON.stringify(lines).includes('test-only-password'));
  } finally { await b.app.close(); }
});
