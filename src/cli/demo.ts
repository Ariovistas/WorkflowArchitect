// End-to-end walkthrough of the plan's procurement demo (S05) and the 1.0 additions, against the
// real HTTP API running in-process on a loopback port. People sign in with passwords and every
// write carries the CSRF token, exactly as the studio does. A virtual clock lets timers be shown.
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.js';
import { checkBackup, makeBackup, type State } from '../server/store.js';
import { applyCommand, procurementScenario, verifyEventChain, type Diagnostic, type InstanceEvent, type ProcessModel } from '../core/index.js';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const PASSWORD = 'demo-walkthrough-only';

export async function runDemo(outDir: string): Promise<void> {
  let clock = Date.UTC(2026, 0, 5, 9, 0, 0); // a Monday, synthetic
  const app = createApp({ dataDir: null, now: () => clock, timerIntervalMs: 0, demoPassword: PASSWORD, streamHeartbeatMs: 60_000 });
  await new Promise<void>((done) => app.server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const base = `${origin}/api/v1`;
  const sessions = new Map<string, { cookie: string; csrf: string }>();

  const login = async (user: string, password = PASSWORD): Promise<[number, Json]> => {
    const res = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: user, password }) });
    const body = await res.json() as Json;
    if (res.ok) sessions.set(user, { cookie: (res.headers.get('set-cookie') ?? '').split(';')[0], csrf: body.csrfToken });
    return [res.status, body];
  };
  const call = async (user: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<[number, Json]> => {
    if (!sessions.has(user)) await login(user);
    const s = sessions.get(user)!;
    const res = await fetch(base + path, {
      method, headers: { Cookie: s.cookie, 'Content-Type': 'application/json', ...(method === 'GET' ? {} : { 'X-CSRF-Token': s.csrf }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: Json = text;
    try { parsed = JSON.parse(text); } catch { /* csv or xml */ }
    return [res.status, parsed];
  };
  const ok = async (user: string, method: string, path: string, body?: unknown, headers?: Record<string, string>) => {
    const [status, json] = await call(user, method, path, body, headers);
    if (status >= 300) throw new Error(`${method} ${path} -> ${status} ${JSON.stringify(json)}`);
    return json;
  };
  const h = (title: string) => console.log(`\n== ${title}`);
  const mins = (ms: number | null) => (ms === null ? 'n/a' : `${(ms / 60_000).toFixed(1)} min`);
  const short = (hash: string) => `${hash.slice(0, 19)}...`;
  mkdirSync(outDir, { recursive: true });
  const P = '/projects/p1/processes/pr1';

  // A live view, as the instance monitor opens it: count change events while the demo runs.
  const live = { events: 0, kinds: new Set<string>() };
  let stopLive: () => void = () => undefined;

  try {
    h('0 / Sign in');
    const [badStatus, bad] = await login('ana', 'not-the-password');
    console.log(`A wrong password is refused: ${badStatus} ${bad.code}`);
    for (const u of ['ana', 'rui', 'pat', 'mo', 'lee', 'fin', 'obs']) await login(u);
    console.log('Ana, Rui, Pat, Mo, Lee, Fin and Obi sign in. Each gets an HttpOnly session cookie and a CSRF token.');
    const noCsrf = await fetch(`${base}/projects`, { method: 'POST', headers: { Cookie: sessions.get('ana')!.cookie, 'Content-Type': 'application/json' }, body: '{"name":"x"}' });
    console.log(`A write that carries the cookie but not the CSRF token is refused: ${noCsrf.status} ${((await noCsrf.json()) as Json).code}`);

    const ac = new AbortController();
    stopLive = () => ac.abort();
    void (async () => {
      try {
        const res = await fetch(`${base}/projects/p1/stream`, { headers: { Cookie: sessions.get('obs')!.cookie }, signal: ac.signal });
        const reader = res.body!.getReader();
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i: number;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const frame = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const data = frame.split('\n').find((l) => l.startsWith('data: '));
            if (frame.includes('event: change') && data) { live.events++; live.kinds.add(JSON.parse(data.slice(6)).kind); }
          }
        }
      } catch { /* aborted at the end */ }
    })();

    h('1 / Design');
    const draft = await ok('ana', 'GET', `${P}/draft`);
    const model: ProcessModel = draft.model;
    console.log(`Ana opens "${model.title}" (draft revision ${draft.rev}): ${model.nodes.length} nodes, ${model.edges.length} edges, ${model.variables.length} typed variables`);
    console.log(`  variables: ${model.variables.map((v) => `${v.name}:${v.type}${v.restricted ? ' (restricted)' : ''}`).join(', ')}`);

    h('2 / Validate: a deliberate mistake');
    const broken = applyCommand(model, { type: 'retarget', id: 'e_review_done', to: 'decisionJoin' });
    let rev = (await ok('ana', 'PUT', `${P}/draft`, { model: broken }, { 'If-Match': `"${draft.rev}"` })).rev;
    let v = await ok('ana', 'POST', `${P}/validate`);
    console.log(`Ana points the review branch past its parallel join and saves revision ${rev}. Compiler: ${v.ok ? 'accepted' : 'REJECTED'}`);
    for (const d of v.diagnostics.filter((x: Diagnostic) => x.severity === 'error')) {
      console.log(`  ${d.code} at ${d.edgeId ?? d.nodeId}: ${d.message}`);
      console.log(`    fix: ${d.remediation}`);
    }
    rev = (await ok('ana', 'PUT', `${P}/draft`, { model }, { 'If-Match': `"${rev}"` })).rev;
    v = await ok('ana', 'POST', `${P}/validate`);
    console.log(`Ana undoes it and saves revision ${rev}. Compiler: ${v.ok ? 'accepted' : 'rejected'}; semantic digest ${short(v.semanticHash)}`);
    const [staleStatus, stale] = await call('ana', 'PUT', `${P}/draft`, { model }, { 'If-Match': `"${rev - 1}"` });
    console.log(`A save from an older tab (revision ${rev - 1}) is refused: ${staleStatus} ${stale.code}`);

    h('3 / Simulate: manager capacity 1 vs 2 (same seed, paired)');
    const scA = await ok('ana', 'POST', '/projects/p1/scenarios', { processId: 'pr1', name: 'One manager', scenario: procurementScenario(1) });
    const scB = await ok('ana', 'POST', '/projects/p1/scenarios', { processId: 'pr1', name: 'Two managers', scenario: procurementScenario(2) });
    const a = await ok('ana', 'POST', '/projects/p1/simulations', { processId: 'pr1', scenarioId: scA.id });
    const b = await ok('ana', 'POST', '/projects/p1/simulations', { processId: 'pr1', scenarioId: scB.id });
    console.log(`Ana saves two scenarios (${scA.id}, ${scB.id}) and runs both against draft revision ${rev}.`);
    for (const run of [a, b]) {
      const s = run.result.summary;
      const mgr = s.roles.find((r: Json) => r.role === 'manager');
      console.log(`  ${run.result.scenario.name}: ${s.completed} completed, ${s.unfinished} unfinished over ${run.result.replications.length} replications; mean cycle ${mins(s.meanCycleMs)}, p95 ${mins(s.p95CycleMs)}; manager wait ${mins(mgr.meanWaitMs)}, utilization ${(mgr.utilization * 100).toFixed(0)}%, peak queue ${mgr.peakQueue}; bottleneck: ${s.bottleneck ?? 'none'}`);
    }
    const hist = await ok('ana', 'GET', `/projects/p1/simulations/${a.id}/histogram`);
    const peak = hist.histogram.bins.reduce((m: Json, x: Json) => (x.count > m.count ? x : m), hist.histogram.bins[0]);
    console.log(`  Cycle-time histogram (one manager): ${hist.histogram.bins.length} bins of ${mins(hist.histogram.binWidthMs)}; the busiest bin is ${mins(peak.fromMs)}-${mins(peak.toMs)} with ${peak.count} cases`);
    const cmp = await ok('ana', 'GET', `/projects/p1/simulations/compare?left=${a.id}&right=${b.id}`);
    console.log(`  Paired difference (B - A), ${cmp.paired ? 'same seed' : 'different seeds'}:`);
    for (const r of cmp.rows) if (/cycle|manager mean wait/.test(r.metric)) console.log(`    ${r.metric.replace(' (ms)', '')}: ${mins(r.meanDiff)} (range ${mins(r.minDiff)} to ${mins(r.maxDiff)})`);
    writeFileSync(join(outDir, 'simulation-comparison.csv'), (await call('ana', 'GET', `/projects/p1/simulations/compare.csv?left=${a.id}&right=${b.id}`))[1]);
    console.log('  Route weights (70% manager, 80% approved) are modeled assumptions, independent of real guard values.');

    h('4 / Review and publish');
    const [selfStatus, self] = await call('ana', 'POST', `${P}/publish`, { draftRev: rev, semanticHash: v.semanticHash });
    console.log(`Ana tries to publish her own revision: ${selfStatus} ${self.code}`);
    await ok('rui', 'POST', `${P}/reviews`, { draftRev: rev, semanticHash: v.semanticHash, decision: 'changes_requested', comment: 'Please send amounts over 5000 to finance with a clearer step name.' });
    const [blockedStatus, blocked] = await call('rui', 'POST', `${P}/publish`, { draftRev: rev, semanticHash: v.semanticHash });
    console.log(`Rui requests changes; publishing that revision is now refused: ${blockedStatus} ${blocked.code}`);
    const renamed = structuredClone(model);
    renamed.nodes.find((n) => n.id === 'financeApproval')!.label = 'Finance decision (over 5000)';
    rev = (await ok('ana', 'PUT', `${P}/draft`, { model: renamed }, { 'If-Match': `"${rev}"` })).rev;
    const review = await ok('rui', 'GET', `${P}/review`);
    console.log(`Ana renames the finance step and saves revision ${rev}. There is no published version yet, so Rui's review screen lists all ${review.diff.changes.length} parts as new. Blockers: ${review.blockers.length ? review.blockers.join(' ') : 'none'}`);
    await ok('rui', 'POST', `${P}/reviews`, { draftRev: rev, semanticHash: review.compile.semanticHash, decision: 'approved', comment: 'Routes and forms checked.' });
    const pub = await ok('rui', 'POST', `${P}/publish`, { draftRev: rev, semanticHash: review.compile.semanticHash });
    console.log(`Rui approves digest ${short(review.compile.semanticHash)} and publishes version ${pub.version}`);
    writeFileSync(join(outDir, 'purchase-request.bpmn'), (await call('rui', 'GET', `${P}/export?format=bpmn&version=${pub.version}`))[1]);

    h('5 / Execute: approval path');
    const start = await ok('pat', 'POST', '/projects/p1/instances', { processId: 'pr1', input: { requester: 'Pat Example' } }, { 'Idempotency-Key': 'demo-start-1' });
    const replay = await ok('pat', 'POST', '/projects/p1/instances', { processId: 'pr1', input: { requester: 'Pat Example' } }, { 'Idempotency-Key': 'demo-start-1' });
    console.log(`Pat starts ${start.id} (version ${start.version}); retrying with the same Idempotency-Key returns ${replay.id} again, not a second instance`);
    const work = async (user: string, values: Record<string, unknown>) => {
      const tasks = await ok(user, 'GET', '/projects/p1/tasks?mine=1');
      const t = tasks[0];
      clock += 6 * 60_000; // waiting in the work list
      const claimed = await ok(user, 'POST', `/projects/p1/tasks/${t.id}/claim`, { rowVersion: t.rowVersion });
      clock += 4 * 60_000; // working on it
      const done = await ok(user, 'POST', `/projects/p1/tasks/${t.id}/complete`, { rowVersion: claimed.task.rowVersion, values });
      console.log(`  ${user} claims "${t.label}" and submits ${JSON.stringify(values)} -> instance ${done.instance.status.toLowerCase()}`);
      return t;
    };
    await work('pat', { item: 'Standing desk (synthetic)', amount: 4200 });
    const [, wrong] = await call('fin', 'GET', '/projects/p1/tasks?mine=1');
    console.log(`  Fin (finance) sees ${wrong.length} tasks: 4200 is within the manager limit, so the guard routed it to the manager`);
    await work('mo', { approval: 'approved' });
    let inst = await ok('ana', 'GET', `/projects/p1/instances/${start.id}`);
    const timer = inst.timers[0];
    console.log(`  Parallel branches: record ran at once; the hold window waits for a timer due at ${new Date(timer.dueAt).toISOString()}`);
    clock += 30_000;
    console.log(`  +30 s: timer worker fired ${await app.tick()} timers (not due yet)`);
    clock += 31_000;
    console.log(`  +61 s: timer worker fired ${await app.tick()} timer; a second pass fires ${await app.tick()}`);
    inst = await ok('ana', 'GET', `/projects/p1/instances/${start.id}`);
    console.log(`  ${start.id} is ${inst.status}; data: ${JSON.stringify(inst.data)}`);
    console.log(`  Trace: ${inst.events.filter((e: Json) => e.kind !== 'node_entered').map((e: Json) => `${e.kind}${e.nodeId ? `(${e.nodeId})` : ''}`).join(' > ')}`);
    writeFileSync(join(outDir, `instance-${start.id}-events.json`), JSON.stringify(inst.events, null, 2) + '\n');

    h('6 / Operate: reassign, pause, resume, cancel');
    const second = await ok('pat', 'POST', '/projects/p1/instances', { processId: 'pr1', input: { requester: 'Pat Example' } });
    await work('pat', { item: 'Chair (synthetic)', amount: 900 });
    const mgrTask = (await ok('mo', 'GET', '/projects/p1/tasks?mine=1'))[0];
    const claimedByMo = await ok('mo', 'POST', `/projects/p1/tasks/${mgrTask.id}/claim`, { rowVersion: mgrTask.rowVersion });
    const [noReason, nr] = await call('ana', 'POST', `/projects/p1/tasks/${mgrTask.id}/reassign`, { to: 'lee', rowVersion: claimedByMo.task.rowVersion });
    const moved = await ok('ana', 'POST', `/projects/p1/tasks/${mgrTask.id}/reassign`, { to: 'lee', reason: 'Mo is out today (synthetic)', rowVersion: claimedByMo.task.rowVersion });
    console.log(`  Mo claims the approval of ${second.id}. A reassignment without a reason is refused (${noReason} ${nr.code}); with one, it moves to ${moved.task.assignee}`);
    await ok('lee', 'POST', `/projects/p1/tasks/${mgrTask.id}/complete`, { rowVersion: moved.task.rowVersion, values: { approval: 'rejected' } });
    console.log(`  Lee rejects it; ${second.id} ends on the rejection path: ${(await ok('ana', 'GET', `/projects/p1/instances/${second.id}`)).status}`);
    const third = await ok('pat', 'POST', '/projects/p1/instances', { processId: 'pr1', input: { requester: 'Pat Example' } });
    await work('pat', { item: 'Server rack (synthetic)', amount: 64000 });
    let s3 = await ok('ana', 'POST', `/projects/p1/instances/${third.id}/commands`, { kind: 'pause', reason: 'Budget freeze check', expectedSeq: (await ok('ana', 'GET', `/projects/p1/instances/${third.id}`)).seq });
    const finTasks = await ok('fin', 'GET', '/projects/p1/tasks?mine=1');
    const [pausedStatus, paused] = await call('fin', 'POST', `/projects/p1/tasks/${finTasks[0].id}/claim`, { rowVersion: finTasks[0].rowVersion });
    console.log(`  64000 routes to finance. Ana pauses ${third.id}; Fin's claim is refused while paused: ${pausedStatus} ${paused.code}`);
    s3 = await ok('ana', 'POST', `/projects/p1/instances/${third.id}/commands`, { kind: 'resume', expectedSeq: s3.seq });
    const [staleCmd, staleBody] = await call('ana', 'POST', `/projects/p1/instances/${third.id}/commands`, { kind: 'pause', expectedSeq: s3.seq - 1 });
    console.log(`  Resumed. A pause based on an old view is refused: ${staleCmd} ${staleBody.code}`);
    s3 = await ok('ana', 'POST', `/projects/p1/instances/${third.id}/commands`, { kind: 'cancel', reason: 'Duplicate request', expectedSeq: s3.seq });
    const [lateStatus, late] = await call('fin', 'POST', `/projects/p1/tasks/${finTasks[0].id}/claim`, {});
    console.log(`  Cancelled with a reason: ${s3.status}; open task is ${s3.tasks.find((t: Json) => t.nodeId === 'financeApproval').status}; a late claim is refused: ${lateStatus} ${late.code}`);

    h('7 / BPMN: round trip and a partner file');
    const xml = (await call('ana', 'GET', `${P}/export?format=bpmn&version=${pub.version}`))[1] as string;
    const back = await ok('ana', 'POST', '/projects/p1/imports', { name: 'Purchase request (round trip)', xml });
    console.log(`  Exported version ${pub.version} and imported it again as ${back.id}: semantic digest ${back.compile.semanticHash === pub.semanticHash ? 'identical' : 'DIFFERENT'}, ${back.diagnostics.length} diagnostics`);
    const here = dirname(fileURLToPath(import.meta.url));
    const samples = resolve(here, '../../../samples/bpmn');
    const partner = readFileSync(join(samples, 'partner-expense-claim.bpmn'), 'utf8');
    const [rej, rejBody] = await call('ana', 'POST', '/projects/p1/imports', { xml: partner });
    console.log(`  A partner file with plain condition text is refused (${rej} ${rejBody.code}): ${rejBody.diagnostics.filter((d: Json) => d.severity === 'error').map((d: Json) => d.code).join(', ')}`);
    const mapped = await ok('ana', 'POST', '/projects/p1/imports', { xml: partner, mapConditionText: true, dryRun: true });
    console.log(`  With condition mapping turned on (dry run): ${mapped.ok ? 'accepted' : 'rejected'} with ${mapped.diagnostics.length} warnings to confirm (${[...new Set(mapped.diagnostics.map((d: Json) => d.code))].join(', ')}); nothing saved`);
    const [unsafeStatus, unsafe] = await call('ana', 'POST', '/projects/p1/imports', { xml: readFileSync(join(samples, 'unsafe-entity.bpmn'), 'utf8') });
    console.log(`  A file with a DOCTYPE entity is refused before parsing anything else: ${unsafeStatus} ${unsafe.diagnostics[0].code}`);

    h('8 / Reports and audit');
    const rep = await ok('obs', 'GET', '/projects/p1/reports/observed?processId=pr1');
    console.log(`  Obi (observer) opens the observed report: ${rep.counts.total} cases (${rep.counts.COMPLETED} completed, ${rep.counts.CANCELLED} cancelled); ${rep.completeness.note}`);
    for (const n of rep.nodes.filter((x: Json) => x.tasks)) console.log(`    ${n.label} (${n.role}): ${n.tasks} tasks, mean wait ${mins(n.wait.meanMs)}, mean work ${mins(n.service.meanMs)}${n.reassignments ? `, ${n.reassignments} reassigned` : ''}`);
    writeFileSync(join(outDir, 'instances.csv'), (await call('obs', 'GET', '/projects/p1/reports/instances.csv'))[1]);
    writeFileSync(join(outDir, 'tasks.csv'), (await call('obs', 'GET', '/projects/p1/reports/tasks.csv'))[1]);
    const audit = await ok('obs', 'GET', '/projects/p1/audit');
    console.log(`  Audit: ${audit.instances.length} event chains ${audit.ok ? 'all verify' : 'HAVE PROBLEMS'}; published versions recompile to their stored digests: ${audit.processes.every((p: Json) => p.versions.every((x: Json) => x.recompiles))}`);
    const tampered: InstanceEvent[] = structuredClone(inst.events);
    (tampered[3].detail ??= {}).note = 'edited afterwards';
    const check = verifyEventChain(tampered);
    console.log(`  Editing one stored event by hand breaks the chain at event ${check.brokenAt}: ${check.reason}`);

    h('9 / Backup');
    const backup = makeBackup(app.store.read() as State, clock);
    writeFileSync(join(outDir, 'backup.json'), JSON.stringify(backup));
    const verified = checkBackup(structuredClone(backup), clock);
    console.log(`  Backup of ${backup.counts.instances} instances and ${backup.counts.events} events (sessions left out): verification ${verified.ok ? 'passes' : 'FAILS'}`);
    const broken2 = structuredClone(backup);
    broken2.state.instances[0].events[1].actor = 'someone-else';
    console.log(`  The same backup with one event edited is refused: ${checkBackup(broken2, clock).issues.map((i) => i.message).join('; ')}`);

    stopLive();
    await new Promise((r) => setTimeout(r, 50));
    console.log(`\n  Obi's live view received ${live.events} change events (${[...live.kinds].sort().join(', ')}) without refreshing.`);

    h('10 / Outputs');
    console.log(`  ${resolve(outDir)}`);
    console.log('    purchase-request.bpmn          restricted BPMN 2.0 export with WorkflowArchitect extensions');
    console.log('    simulation-comparison.csv      paired comparison, capacity 1 vs 2');
    console.log(`    ${`instance-${start.id}-events.json`.padEnd(30)} hash-chained event trace of the approved request`);
    console.log('    instances.csv, tasks.csv       observed history (no data values, so restricted fields never leave)');
    console.log('    backup.json                    checksummed backup');
    console.log('\nDemo finished. Everything above used synthetic data and stayed on this machine.');
  } finally {
    stopLive();
    await app.close();
  }
}
