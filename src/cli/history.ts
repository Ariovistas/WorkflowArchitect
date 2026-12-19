// Synthetic operating history for screenshots, reports and the demo: two weeks of made-up cases
// across all four demo processes, driven through the real HTTP API with a virtual clock.
// A small discrete-event loop decides who acts next, so cases overlap the way real work does.
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.js';
import { parseExpr, uniform01, type ProcessModel } from '../core/index.js';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface HistoryOptions {
  dataDir: string | null;
  demoPassword?: string;
  /** virtual start (a Monday 09:00 UTC) */
  start?: number;
  days?: number;
  seed?: number;
  quiet?: boolean;
}

export interface HistorySummary {
  instances: number;
  completed: number;
  running: number;
  paused: number;
  cancelled: number;
  versions: Record<string, number>;
  simulations: number;
  endsAt: number;
}

const HOUR = 3_600_000;
const MIN = 60_000;

/** Who works each task role in the demo directory. */
const WORKERS: Record<string, string[]> = {
  requester: ['pat', 'hana'], manager: ['mo', 'lee'], finance: ['fin'], clerk: ['cleo'], hr: ['hana'], it: ['ivo'], facilities: ['fay'],
};
/** Mean minutes before someone picks a task up, and how long the work takes. */
const PACE: Record<string, [number, number]> = {
  requester: [10, 6], manager: [95, 8], finance: [160, 15], clerk: [25, 12], hr: [40, 20], it: [120, 35], facilities: [90, 25],
};

const PEOPLE = ['Alex Sample', 'Jordan Example', 'Sam Placeholder', 'Robin Testcase', 'Casey Fictional', 'Morgan Synthetic', 'Taylor Demo', 'Riley Mock'];
const ITEMS = ['Ergonomic chair', 'Laptop dock', 'Team offsite venue', 'Conference tickets', 'Monitor arm', 'Whiteboard wall', 'Test devices', 'Training licences'];
const SUPPLIERS = ['Example Office Supply Ltd', 'Placeholder Logistics', 'Sample Cloud Co', 'Fictional Print House'];

/**
 * A Monday 09:00 UTC far enough back that the whole synthetic window has already happened, so a
 * server started right after seeding has no events from the future and no long-overdue timers.
 */
export function recentMonday(nowMs: number, days: number): number {
  const DAY = 86_400_000;
  const candidate = Math.floor(nowMs / DAY) * DAY - (days + 1) * DAY + 9 * 3_600_000;
  const back = (new Date(candidate).getUTCDay() + 6) % 7;
  return candidate - back * DAY;
}

export async function seedHistory(opts: HistoryOptions): Promise<HistorySummary> {
  const start = opts.start ?? Date.UTC(2026, 0, 5, 9, 0, 0);
  const days = opts.days ?? 10;
  const seed = opts.seed ?? 11;
  let clock = start;
  let draws = 0;
  const u = (...parts: (string | number)[]) => uniform01('history', seed, draws++, ...parts);
  const exp = (meanMin: number) => Math.max(1, Math.round(-Math.log(1 - u() * 0.999) * meanMin)) * MIN;
  const pick = <T>(xs: T[]) => xs[Math.floor(u() * xs.length) % xs.length];
  const log = (...a: unknown[]) => { if (!opts.quiet) console.log(...a); };

  const app = createApp({ dataDir: opts.dataDir, now: () => clock, timerIntervalMs: 0, auth: 'header', demoPassword: opts.demoPassword });
  await new Promise<void>((done) => app.server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/v1`;
  const call = async (user: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<[number, Json]> => {
    const res = await fetch(base + path, { method, headers: { 'X-Demo-User': user, 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    try { return [res.status, JSON.parse(text)]; } catch { return [res.status, text]; }
  };
  const ok = async (user: string, method: string, path: string, body?: unknown, headers?: Record<string, string>) => {
    const [s, j] = await call(user, method, path, body, headers);
    if (s >= 300) throw new Error(`${method} ${path} -> ${s} ${JSON.stringify(j)}`);
    return j;
  };
  const publish = async (project: string, pid: string, reviewer = 'rui') => {
    const v = await ok('ana', 'POST', `/projects/${project}/processes/${pid}/validate`);
    await ok(reviewer, 'POST', `/projects/${project}/processes/${pid}/reviews`, { draftRev: v.draftRev, semanticHash: v.semanticHash, decision: 'approved', comment: 'Checked the routes and the forms.' });
    return ok(reviewer, 'POST', `/projects/${project}/processes/${pid}/publish`, { draftRev: v.draftRev, semanticHash: v.semanticHash });
  };
  const editLimit = async (limit: number) => {
    const d = await ok('ana', 'GET', '/projects/p1/processes/pr1/draft');
    const m: ProcessModel = d.model;
    const e = m.edges.find((x) => x.id === 'e_to_manager')!;
    e.condition = parseExpr(`amount <= ${limit}`);
    return ok('ana', 'PUT', '/projects/p1/processes/pr1/draft', { model: m }, { 'If-Match': `"${d.rev}"` });
  };

  try {
    // Version 1 of everything on the first morning.
    for (const [project, pid] of [['p1', 'pr1'], ['p1', 'pr2'], ['p2', 'pr3'], ['p2', 'pr4']]) await publish(project, pid);
    log('Published version 1 of the four demo processes.');

    type Ev = { at: number; seq: number; run: () => Promise<void> };
    const queue: Ev[] = [];
    let seqNo = 0;
    const at = (t: number, run: () => Promise<void>) => { queue.push({ at: t, seq: seqNo++, run }); };
    const scheduled = new Set<string>();
    const instanceProject = new Map<string, string>();

    const valueFor = (f: Json, ctx: Json): unknown => {
      switch (f.variable) {
        case 'amount': return [400, 1200, 2600, 4200, 6800, 9500, 18000, 64000, 140000, 310000][Math.floor(u() * 10) % 10];
        case 'item': return pick(ITEMS);
        case 'supplier': return pick(SUPPLIERS);
        case 'bankRef': return `TEST-REF-${String(Math.floor(u() * 9000) + 1000)}`;
        case 'approval': return u() < 0.86 ? 'approved' : 'rejected';
        case 'days': return 1 + Math.floor(u() * 9);
        case 'planWeeks': return 2 + Math.floor(u() * 10);
        case 'needsPlan': return u() < 0.4;
        default: break;
      }
      if (f.type === 'boolean') return true;
      if (f.type === 'enum') return pick(f.values);
      if (f.type === 'integer') return 1;
      return `${ctx?.requester ?? 'synthetic'} note`;
    };

    const follow = async (project: string, instId: string) => {
      const inst = await ok('ana', 'GET', `/projects/${project}/instances/${instId}`);
      for (const t of inst.tasks) {
        if ((t.status !== 'open') || scheduled.has(t.id)) continue;
        scheduled.add(t.id);
        const [waitMin, workMin] = PACE[t.role] ?? [30, 10];
        // The person who raised a request fills in its first form; other work goes to someone with the role.
        const who = t.role === 'requester' && inst.startedBy ? inst.startedBy as string : pick(WORKERS[t.role] ?? ['ana']);
        const claimAt = clock + exp(waitMin);
        at(claimAt, async () => {
          const [s, c] = await call(who, 'POST', `/projects/${project}/tasks/${t.id}/claim`, {});
          if (s !== 200) return;
          at(clock + exp(workMin), async () => {
            const tasks = await ok(who, 'GET', `/projects/${project}/tasks?mine=1`);
            const mine = tasks.find((x: Json) => x.id === t.id);
            if (!mine) return;
            const values: Record<string, unknown> = {};
            for (const f of mine.fields) values[f.variable] = valueFor(f, mine.context);
            const [s2] = await call(who, 'POST', `/projects/${project}/tasks/${t.id}/complete`, { rowVersion: c.task.rowVersion, values });
            if (s2 === 200) await follow(project, instId);
          });
        });
      }
      for (const tm of inst.timers) {
        if (tm.status !== 'pending' || scheduled.has(tm.id)) continue;
        scheduled.add(tm.id);
        at(tm.dueAt, async () => { await app.tick(); await follow(project, instId); });
      }
    };

    const starters: { project: string; pid: string; who: () => string; input: () => Record<string, unknown>; perDay: number }[] = [
      { project: 'p1', pid: 'pr1', who: () => 'pat', input: () => ({ requester: pick(PEOPLE) }), perDay: 4 },
      { project: 'p1', pid: 'pr2', who: () => 'cleo', input: () => ({}), perDay: 2 },
      { project: 'p2', pid: 'pr3', who: () => 'hana', input: () => ({ starter: pick(PEOPLE), startDate: '2026-02-02' }), perDay: 0.6 },
      { project: 'p2', pid: 'pr4', who: () => pick(['pat', 'hana']), input: () => ({ employee: pick(PEOPLE) }), perDay: 1.5 },
    ];
    const end = start + days * 24 * HOUR;
    for (let d = 0; d < days; d++) {
      const dayStart = start + d * 24 * HOUR;
      const weekday = new Date(dayStart).getUTCDay();
      if (weekday === 0 || weekday === 6) continue;
      for (const s of starters) {
        const n = Math.floor(s.perDay) + (u() < s.perDay % 1 ? 1 : 0);
        for (let k = 0; k < n; k++) {
          at(dayStart + Math.floor(u() * 8 * HOUR), async () => {
            const inst = await ok(s.who(), 'POST', `/projects/${s.project}/instances`, { processId: s.pid, input: s.input() });
            instanceProject.set(inst.id, s.project);
            await follow(s.project, inst.id);
          });
        }
      }
    }
    // Midway the manager limit rises to 7500 and becomes version 2 (after one round of review).
    // (In a short run it moves to the middle of the window so version 2 always exists.)
    at(start + Math.min(4 * 24 * HOUR + 2 * HOUR, Math.floor((days * 24 * HOUR - 17 * HOUR) / 2)), async () => {
      const saved = await editLimit(10000);
      const v = await ok('ana', 'POST', '/projects/p1/processes/pr1/validate');
      await ok('rui', 'POST', '/projects/p1/processes/pr1/reviews', { draftRev: saved.rev, semanticHash: v.semanticHash, decision: 'changes_requested', comment: 'Finance agreed to 7500, not 10000.' });
      await editLimit(7500);
      await publish('p1', 'pr1');
      log('Purchase request version 2: manager limit 7500 (after one requested change).');
    });

    // Run until the end of the window; whatever is still queued stays as live work.
    const cutoff = end - 17 * HOUR; // late afternoon of the last day, so some work is still in flight
    while (queue.length) {
      queue.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const next = queue[0];
      if (next.at > cutoff) break;
      queue.shift();
      clock = Math.max(clock, next.at);
      await next.run();
    }
    clock = cutoff;
    await app.tick();

    // Operator moments: one reassignment, one pause, one cancellation.
    // A late request reaches Mo just before the cut-off; Mo is then out, so Ana hands it to Lee.
    const late = await ok('pat', 'POST', '/projects/p1/instances', { processId: 'pr1', input: { requester: pick(PEOPLE) } });
    const form = (await ok('pat', 'GET', '/projects/p1/tasks?mine=1') as Json[]).find((t) => t.instanceId === late.id);
    const claimedForm = await ok('pat', 'POST', `/projects/p1/tasks/${form.id}/claim`, { rowVersion: form.rowVersion });
    await ok('pat', 'POST', `/projects/p1/tasks/${form.id}/complete`, { rowVersion: claimedForm.task.rowVersion, values: { item: 'Laptop dock', amount: 1200 } });
    const mgr = (await ok('mo', 'GET', '/projects/p1/tasks?mine=1') as Json[]).find((t) => t.instanceId === late.id);
    const byMo = await ok('mo', 'POST', `/projects/p1/tasks/${mgr.id}/claim`, { rowVersion: mgr.rowVersion });
    await ok('ana', 'POST', `/projects/p1/tasks/${mgr.id}/reassign`, { to: 'lee', reason: 'Covering while the first approver is out (synthetic).', rowVersion: byMo.task.rowVersion });
    const running = (await ok('ana', 'GET', '/projects/p1/instances?status=RUNNING')) as Json[];
    if (running.length > 2) {
      const a = running[running.length - 1];
      await ok('ana', 'POST', `/projects/p1/instances/${a.id}/commands`, { kind: 'cancel', reason: 'Raised twice by mistake (synthetic).', expectedSeq: a.seq });
      const b = running[running.length - 2];
      await ok('ana', 'POST', `/projects/p1/instances/${b.id}/commands`, { kind: 'pause', reason: 'Waiting for a budget check (synthetic).', expectedSeq: b.seq });
    }

    // A pending draft for the review screen: rename a task and move the finance lane.
    const d = await ok('ana', 'GET', '/projects/p1/processes/pr1/draft');
    const m: ProcessModel = d.model;
    m.nodes.find((n) => n.id === 'financeApproval')!.label = 'Finance decision (over limit)';
    const e = m.edges.find((x) => x.id === 'e_to_manager')!;
    e.condition = parseExpr('amount <= 8000');
    await ok('ana', 'PUT', '/projects/p1/processes/pr1/draft', { model: m }, { 'If-Match': `"${d.rev}"` });

    // Saved scenarios and two paired runs for the simulation screen.
    const one = await ok('ana', 'POST', '/projects/p1/scenarios', { processId: 'pr1', name: 'One manager', scenario: { capacities: { requester: 10, manager: 1, finance: 1 }, seed: 7 } });
    const two = await ok('ana', 'POST', '/projects/p1/scenarios', { processId: 'pr1', name: 'Two managers', scenario: { capacities: { requester: 10, manager: 2, finance: 1 }, seed: 7 } });
    const latest = (await ok('ana', 'GET', '/projects/p1/processes/pr1/versions') as Json[]).at(-1).version;
    await ok('ana', 'POST', '/projects/p1/simulations', { processId: 'pr1', version: latest, scenarioId: one.id });
    await ok('ana', 'POST', '/projects/p1/simulations', { processId: 'pr1', version: latest, scenarioId: two.id });

    const all = [...(await ok('ana', 'GET', '/projects/p1/instances?limit=500')), ...(await ok('ana', 'GET', '/projects/p2/instances?limit=500'))] as Json[];
    const count = (st: string) => all.filter((i) => i.status === st).length;
    const versions: Record<string, number> = {};
    for (const [project, pid] of [['p1', 'pr1'], ['p1', 'pr2'], ['p2', 'pr3'], ['p2', 'pr4']]) {
      versions[pid] = (await ok('ana', 'GET', `/projects/${project}/processes/${pid}/versions`)).length;
    }
    const summary: HistorySummary = {
      instances: all.length, completed: count('COMPLETED'), running: count('RUNNING'), paused: count('PAUSED'), cancelled: count('CANCELLED'),
      versions, simulations: 2, endsAt: clock,
    };
    log(`History: ${summary.instances} cases (${summary.completed} completed, ${summary.running} running, ${summary.paused} paused, ${summary.cancelled} cancelled) up to ${new Date(clock).toISOString()}.`);
    return summary;
  } finally {
    await app.close();
  }
}
