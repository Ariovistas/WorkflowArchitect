// HTTP API (plan S04 "HTTP command and query contracts"), node:http only, loopback by default.
// Identity: password sign-in with an HttpOnly session cookie and a CSRF token on every write.
// A header-based identity (X-Demo-User) exists only when the caller turns it on, for tests and dev.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  CanonicalError, ScenarioError, RuntimeError, TEMPLATES, blankModel, canonicalJson, claimTask, cmp, command, compare, compile,
  completeTask, defaultScenarioFor, diffModels, distribution, fireDueTimers, histogram, importBpmn, observedReport, reassignTask,
  releaseTask, semanticHash, simulate, startInstance, taskIntervals, toBpmnXml, toCsv, validateScenario, verifyEventChain, visibleData,
  type Actor, type CompiledIR, type ProcessModel, type Scenario,
  COMPILER_VERSION,
} from '../core/index.js';
import { LoginThrottle, SESSION_COOKIE, SESSION_TTL_MS, newToken, readCookie, safeEqual, sessionCookie, sha256, verifyPassword } from './auth.js';
import { HttpError, Router, isStream, isText, readJson, sendJson, sendText, serveStatic, type Params, type TextPayload } from './http.js';
import { Metrics } from './metrics.js';
import { DEFAULT_DEMO_PASSWORD, seedWith } from './seed.js';
import {
  PROJECT_ROLES, Store, type Membership, type ProcessRecord, type ProjectRole, type Session, type State, type StoredInstance,
} from './store.js';

export { HttpError } from './http.js';

export interface AppOptions {
  dataDir: string | null;
  staticDir?: string | null;
  now?: () => number;
  /** run the timer worker on an interval (ms); 0 disables it */
  timerIntervalMs?: number;
  /** 'session' (default): password sign-in. 'header': also trust X-Demo-User (tests and local dev only). */
  auth?: 'session' | 'header';
  /** password for the seeded demo accounts on a fresh data directory */
  demoPassword?: string;
  /** list demo account names on the sign-in page (off for anything shared) */
  demoHints?: boolean;
  /** mark the session cookie Secure (turn on behind HTTPS) */
  secureCookies?: boolean;
  /** heartbeat interval for live event streams */
  streamHeartbeatMs?: number;
  /** one JSON line per request; no bodies, no secrets */
  log?: (line: Record<string, unknown>) => void;
}

const CAN = {
  design: ['admin', 'designer'] as ProjectRole[],
  publish: ['admin', 'reviewer'] as ProjectRole[],
  start: ['admin', 'designer', 'participant'] as ProjectRole[],
  operate: ['admin'] as ProjectRole[],
  seeAllTasks: ['admin', 'reviewer', 'observer'] as ProjectRole[],
};

const OPEN = new Set(['/api/v1/health', '/api/v1/health/live', '/api/v1/health/ready', '/api/v1/metrics', '/api/v1/auth/login', '/api/v1/auth/demo-users']);
const MAX_PROJECT_EVENTS = 5000;
const MAX_STREAMS_PER_USER = 5;

type Ctx = {
  req: IncomingMessage;
  url: URL;
  params: Params;
  user: string;
  session: Session | null;
  body: unknown;
  requestId: string;
  ip: string;
};

type Result = [number, unknown] | [number, unknown, Record<string, string>];
type Handler = (ctx: Ctx) => Promise<Result> | Result;

export interface App {
  server: Server;
  store: Store;
  metrics: Metrics;
  tick: () => Promise<number>;
  close: () => Promise<void>;
  routes: () => { method: string; pattern: string }[];
}

export function createApp(opts: AppOptions): App {
  const now = opts.now ?? (() => Date.now());
  const authMode = opts.auth ?? 'session';
  const store = new Store(opts.dataDir, seedWith(opts.demoPassword ?? DEFAULT_DEMO_PASSWORD), now());
  const metrics = new Metrics();
  const throttle = new LoginThrottle();
  const router = new Router<Handler>();
  const route = (method: string, pattern: string, h: Handler) => router.add(method, '/api/v1' + pattern, h);
  const listeners = new Set<() => void>();
  const streams = new Map<string, number>();
  const openStreams = new Set<() => void>();

  /** Every committed write notifies live streams. */
  const tx = async <T>(fn: (s: State) => T): Promise<T> => {
    const out = await store.transact(fn);
    for (const l of [...listeners]) l();
    return out;
  };

  metrics.gauge('workflowarchitect_instances', () => store.read().instances.length);
  metrics.gauge('workflowarchitect_open_tasks', () => store.read().instances.reduce((n, i) => n + i.tasks.filter((t) => t.status === 'open' || t.status === 'claimed').length, 0));
  metrics.gauge('workflowarchitect_pending_timers', () => store.read().instances.reduce((n, i) => n + i.timers.filter((t) => t.status === 'pending').length, 0));
  metrics.gauge('workflowarchitect_live_streams', () => [...streams.values()].reduce((a, b) => a + b, 0));
  metrics.gauge('workflowarchitect_sessions', () => store.read().sessions.filter((x) => x.expiresAt > now()).length);

  // ------------------------------------------------------------ helpers
  const member = (s: Readonly<State>, projectId: string, user: string): Membership => {
    const m = s.memberships.find((x) => x.projectId === projectId && x.userId === user);
    // Not a member: answer as if the project does not exist, so ids leak nothing.
    if (!m || !s.projects.some((p) => p.id === projectId)) throw new HttpError(404, 'not_found', 'Project not found.');
    return m;
  };
  const allow = (m: Membership, roles: ProjectRole[], what: string) => {
    if (!roles.includes(m.role)) throw new HttpError(403, 'forbidden', `Your role (${m.role}) cannot ${what}.`);
  };
  const writable = (s: Readonly<State>, projectId: string) => {
    if (s.projects.find((p) => p.id === projectId)?.archived) throw new HttpError(409, 'archived', 'The project is archived and read-only. An admin can restore it.');
  };
  const processOf = (s: Readonly<State>, projectId: string, id: string): ProcessRecord => {
    const p = s.processes.find((x) => x.projectId === projectId && x.id === id);
    if (!p) throw new HttpError(404, 'not_found', 'Process not found.');
    return p as ProcessRecord;
  };
  const instanceOf = (s: Readonly<State>, projectId: string, id: string): StoredInstance => {
    const i = s.instances.find((x) => x.projectId === projectId && x.id === id);
    if (!i) throw new HttpError(404, 'not_found', 'Instance not found.');
    return i as StoredInstance;
  };
  const versionOf = (s: Readonly<State>, inst: StoredInstance) => {
    const v = processOf(s, inst.projectId, inst.processId).versions.find((x) => x.version === inst.version);
    if (!v) throw new HttpError(500, 'corrupt_state', 'Pinned version is missing.');
    return v;
  };
  const irOf = (s: Readonly<State>, inst: StoredInstance): CompiledIR => versionOf(s, inst).ir;
  const actorOf = (s: Readonly<State>, user: string): Actor => {
    const u = s.users.find((x) => x.id === user);
    if (!u) throw new HttpError(404, 'not_found', 'User not found.');
    return { id: u.id, roles: u.taskRoles };
  };
  const obj = (body: unknown): Record<string, unknown> => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'invalid_body', 'Send a JSON object.');
    return body as Record<string, unknown>;
  };
  const int = (v: unknown, name: string): number | undefined => {
    if (v === undefined || v === null) return undefined;
    if (typeof v !== 'number' || !Number.isSafeInteger(v)) throw new HttpError(400, 'invalid_body', `${name} must be a whole number.`);
    return v;
  };
  const str = (v: unknown, name: string, max: number, required = true): string => {
    const t = typeof v === 'string' ? v.trim() : '';
    if ((required && !t) || t.length > max) throw new HttpError(400, 'invalid_body', `${name} needs 1-${max} characters.`);
    return t;
  };
  const qint = (url: URL, name: string): number | undefined => {
    const v = url.searchParams.get(name);
    if (v === null || v === '') return undefined;
    const n = Number(v);
    if (!Number.isSafeInteger(n)) throw new HttpError(400, 'invalid_query', `${name} must be a whole number.`);
    return n;
  };
  /** Project activity feed for live views (plan C15). Kinds and ids only, never data values. */
  const pe = (s: State, projectId: string, kind: string, objectId: string, actor: string | null, instanceSeq?: number) => {
    const seq = (s.counters.projectEvent[projectId] ?? 0) + 1;
    s.counters.projectEvent[projectId] = seq;
    s.projectEvents.push({ projectId, seq, kind, objectId, actor, ts: now(), ...(instanceSeq !== undefined ? { instanceSeq } : {}) });
    const mine = s.projectEvents.filter((e) => e.projectId === projectId);
    if (mine.length > MAX_PROJECT_EVENTS) {
      const cut = mine[mine.length - MAX_PROJECT_EVENTS].seq;
      s.projectEvents = s.projectEvents.filter((e) => e.projectId !== projectId || e.seq >= cut);
    }
  };

  /** Idempotent write: same key and body replays the saved answer; same key, other body is a conflict. */
  const idempotent = async (ctx: Ctx, projectId: string, op: string, run: (s: State) => Result): Promise<Result> => {
    const key = ctx.req.headers['idempotency-key'];
    if (typeof key !== 'string' || !key) return tx(run);
    if (key.length > 128) throw new HttpError(400, 'invalid_key', 'Idempotency-Key is too long.');
    const bodyDigest = createHash('sha256').update(op + '\n' + canonicalJson(ctx.body ?? null)).digest('hex');
    return tx((s) => {
      const prior = s.receipts.find((r) => r.projectId === projectId && r.actor === ctx.user && r.key === key);
      if (prior) {
        if (prior.bodyDigest !== bodyDigest) throw new HttpError(409, 'key_conflict', 'This Idempotency-Key was already used for a different request.');
        return [prior.status, prior.response] as Result;
      }
      const out = run(s);
      s.receipts.push({ projectId, actor: ctx.user, key, bodyDigest, status: out[0], response: out[1], createdAt: now() });
      if (s.receipts.length > 5000) s.receipts.splice(0, s.receipts.length - 5000);
      return out;
    });
  };

  const instanceView = (s: Readonly<State>, inst: StoredInstance, full: boolean) => {
    const ir = irOf(s, inst);
    const p = processOf(s, inst.projectId, inst.processId);
    const base = {
      id: inst.id, processId: inst.processId, processName: p.name, version: inst.version, semanticHash: inst.semanticHash, status: inst.status,
      seq: inst.seq, startedAt: inst.startedAt, endedAt: inst.endedAt, startedBy: inst.startedBy, blocked: inst.blocked,
      openTasks: inst.tasks.filter((t) => t.status === 'open' || t.status === 'claimed').length,
      pendingTimers: inst.timers.filter((t) => t.status === 'pending').length,
      activeNodes: [...new Set(inst.tokens.filter((t) => t.status === 'ready' || t.status === 'waiting').map((t) => t.nodeId))],
    };
    if (!full) return base;
    return {
      ...base,
      data: visibleData(ir, inst.data),
      tokens: inst.tokens.map((t) => ({ id: t.id, nodeId: t.nodeId, status: t.status, branch: t.branch, depth: t.frames.length })),
      tasks: inst.tasks,
      timers: inst.timers,
      events: inst.events,
    };
  };

  const taskView = (s: Readonly<State>, inst: StoredInstance, taskId: string) => {
    const ir = irOf(s, inst);
    const t = inst.tasks.find((x) => x.id === taskId)!;
    const vars = new Map(ir.variables.map((v) => [v.name, v]));
    return {
      ...t,
      instanceId: inst.id,
      processId: inst.processId,
      processName: processOf(s, inst.projectId, inst.processId).name,
      instanceStatus: inst.status,
      context: visibleData(ir, inst.data),
      fields: t.fields.map((f) => ({ ...f, type: vars.get(f.variable)?.type, values: vars.get(f.variable)?.values ?? null })),
    };
  };

  const taskInstance = (s: Readonly<State>, projectId: string, taskId: string): StoredInstance => {
    const instId = taskId.split('.k')[0];
    const inst = instanceOf(s, projectId, instId);
    if (!inst.tasks.some((t) => t.id === taskId)) throw new HttpError(404, 'not_found', 'Task not found.');
    return inst;
  };

  const projectInstances = (s: Readonly<State>, projectId: string, url: URL) => {
    const processId = url.searchParams.get('processId');
    const version = qint(url, 'version');
    const from = qint(url, 'from');
    const to = qint(url, 'to');
    return s.instances.filter((i) => i.projectId === projectId
      && (!processId || i.processId === processId)
      && (version === undefined || i.version === version)
      && (from === undefined || i.startedAt >= from)
      && (to === undefined || i.startedAt < to));
  };

  const csv = (header: string[], rows: (string | number | boolean | null | undefined)[][], filename: string): TextPayload =>
    ({ contentType: 'text/csv', text: toCsv(header, rows), filename });

  const emptyLike = (m: ProcessModel): ProcessModel => ({ ...m, variables: [], nodes: [], edges: [], lanes: [], layout: [] });

  // ------------------------------------------------------------ health, metrics
  route('GET', '/health', () => [200, { status: 'ok', compiler: COMPILER_VERSION, time: now() }]);
  route('GET', '/health/live', () => [200, { status: 'live' }]);
  route('GET', '/health/ready', () => {
    const s = store.read();
    return [200, { status: 'ready', schema: s.schema, migratedOnLoad: store.migratedOnLoad, ui: staticDir !== null, persistent: opts.dataDir !== null }];
  });
  route('GET', '/metrics', () => [200, { contentType: 'text/plain; version=0.0.4', text: metrics.render() }]);

  // ------------------------------------------------------------ sign-in
  route('GET', '/auth/demo-users', () => {
    if (!opts.demoHints) return [200, { hints: false, users: [] }];
    const s = store.read();
    return [200, { hints: true, users: s.users.filter((u) => u.status === 'active').map((u) => ({ id: u.id, name: u.name })) }];
  });
  route('POST', '/auth/login', async (ctx) => {
    const body = obj(ctx.body);
    const username = typeof body.username === 'string' ? body.username.trim().toLowerCase().slice(0, 64) : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const keys = [`u:${username}`, `ip:${ctx.ip}`];
    const wait = throttle.blocked(keys, now());
    if (wait !== null) {
      metrics.inc('workflowarchitect_login_total', { outcome: 'throttled' });
      throw new HttpError(429, 'too_many_attempts', 'Too many failed sign-ins. Wait a few minutes and try again.', [], { 'Retry-After': String(Math.ceil(wait / 1000)) });
    }
    const u = store.read().users.find((x) => x.id === username);
    const good = verifyPassword(password.slice(0, 1024), u?.passwordHash ?? null) && u?.status === 'active';
    if (!good || !u) {
      throttle.fail(keys, now());
      metrics.inc('workflowarchitect_login_total', { outcome: 'failed' });
      throw new HttpError(401, 'invalid_credentials', 'Wrong username or password.');
    }
    throttle.succeed([`u:${username}`]);
    const token = newToken();
    const csrf = newToken();
    const t = now();
    await tx((s) => {
      s.sessions = s.sessions.filter((x) => x.expiresAt > t);
      const mine = s.sessions.filter((x) => x.userId === u.id);
      if (mine.length >= 10) s.sessions = s.sessions.filter((x) => x !== mine[0]);
      s.sessions.push({ idHash: sha256(token), userId: u.id, csrf, createdAt: t, expiresAt: t + SESSION_TTL_MS });
    });
    metrics.inc('workflowarchitect_login_total', { outcome: 'ok' });
    return [200, { user: { id: u.id, name: u.name, taskRoles: u.taskRoles }, csrfToken: csrf, expiresAt: t + SESSION_TTL_MS },
      { 'Set-Cookie': sessionCookie(token, { secure: !!opts.secureCookies, maxAgeSec: SESSION_TTL_MS / 1000 }) }];
  });
  route('POST', '/auth/logout', async (ctx) => {
    if (ctx.session) {
      const id = ctx.session.idHash;
      await tx((s) => { s.sessions = s.sessions.filter((x) => x.idHash !== id); });
    }
    return [200, { signedOut: true }, { 'Set-Cookie': sessionCookie('', { secure: !!opts.secureCookies, maxAgeSec: 0 }) }];
  });
  route('GET', '/auth/session', (ctx) => {
    const u = store.read().users.find((x) => x.id === ctx.user)!;
    return [200, { user: { id: u.id, name: u.name, taskRoles: u.taskRoles }, csrfToken: ctx.session?.csrf ?? null, expiresAt: ctx.session?.expiresAt ?? null, mode: ctx.session ? 'session' : 'header' }];
  });

  // ------------------------------------------------------------ people and projects
  route('GET', '/users', () => [200, store.read().users.map((u) => ({ id: u.id, name: u.name, taskRoles: u.taskRoles, status: u.status }))]);
  route('GET', '/me', (ctx) => {
    const s = store.read();
    const u = s.users.find((x) => x.id === ctx.user)!;
    return [200, { id: u.id, name: u.name, taskRoles: u.taskRoles, memberships: s.memberships.filter((m) => m.userId === ctx.user) }];
  });

  route('GET', '/projects', (ctx) => {
    const s = store.read();
    const mine = new Map(s.memberships.filter((m) => m.userId === ctx.user).map((m) => [m.projectId, m.role]));
    return [200, s.projects.filter((p) => mine.has(p.id)).map((p) => ({
      ...p, role: mine.get(p.id),
      processes: s.processes.filter((x) => x.projectId === p.id).length,
      running: s.instances.filter((i) => i.projectId === p.id && (i.status === 'RUNNING' || i.status === 'PAUSED')).length,
    }))];
  });
  route('POST', '/projects', (ctx) => tx((s) => {
    const name = str(obj(ctx.body).name, 'A project name', 80);
    s.counters.project += 1;
    const id = `p${s.counters.project}`;
    s.projects.push({ id, name, archived: false, createdAt: now() });
    s.memberships.push({ projectId: id, userId: ctx.user, role: 'admin', rev: 1 });
    pe(s, id, 'project.created', id, ctx.user);
    return [201, { id, name }] as Result;
  }));
  const setArchived = (archived: boolean) => (ctx: Ctx) => tx((s) => {
    allow(member(s, ctx.params[0], ctx.user), CAN.operate, archived ? 'archive the project' : 'restore the project');
    const p = s.projects.find((x) => x.id === ctx.params[0])!;
    if (p.archived === archived) throw new HttpError(409, archived ? 'already_archived' : 'not_archived', archived ? 'The project is already archived.' : 'The project is not archived.');
    p.archived = archived;
    pe(s, p.id, archived ? 'project.archived' : 'project.restored', p.id, ctx.user);
    return [200, p] as Result;
  });
  route('POST', '/projects/:p/archive', setArchived(true));
  route('POST', '/projects/:p/restore', setArchived(false));

  route('GET', '/projects/:p/members', (ctx) => {
    const s = store.read();
    member(s, ctx.params[0], ctx.user);
    return [200, s.memberships.filter((m) => m.projectId === ctx.params[0]).map((m) => {
      const u = s.users.find((x) => x.id === m.userId)!;
      return { userId: m.userId, name: u.name, taskRoles: u.taskRoles, role: m.role, rev: m.rev };
    })];
  });
  const adminCount = (s: State, projectId: string) => s.memberships.filter((m) => m.projectId === projectId && m.role === 'admin').length;
  route('PUT', '/projects/:p/members/:u', (ctx) => tx((s) => {
    allow(member(s, ctx.params[0], ctx.user), CAN.operate, 'manage members');
    writable(s, ctx.params[0]);
    const body = obj(ctx.body);
    const role = body.role as ProjectRole;
    if (!PROJECT_ROLES.includes(role)) throw new HttpError(400, 'invalid_body', `role must be one of ${PROJECT_ROLES.join(', ')}.`);
    const target = s.users.find((u) => u.id === ctx.params[1]);
    if (!target) throw new HttpError(404, 'not_found', 'User not found.');
    const existing = s.memberships.find((m) => m.projectId === ctx.params[0] && m.userId === target.id);
    const rev = int(body.rev, 'rev');
    if (existing) {
      if (rev !== undefined && rev !== existing.rev) throw new HttpError(409, 'stale_member', `Someone changed this membership (now revision ${existing.rev}).`, [{ currentRev: existing.rev, role: existing.role }]);
      if (existing.role === 'admin' && role !== 'admin' && adminCount(s, ctx.params[0]) === 1) throw new HttpError(409, 'last_admin', 'A project needs at least one admin.');
      if (existing.role !== role) { existing.role = role; existing.rev += 1; }
      pe(s, ctx.params[0], 'member.changed', target.id, ctx.user);
      return [200, existing] as Result;
    }
    const m: Membership = { projectId: ctx.params[0], userId: target.id, role, rev: 1 };
    s.memberships.push(m);
    pe(s, ctx.params[0], 'member.changed', target.id, ctx.user);
    return [201, m] as Result;
  }));
  route('DELETE', '/projects/:p/members/:u', (ctx) => tx((s) => {
    allow(member(s, ctx.params[0], ctx.user), CAN.operate, 'manage members');
    writable(s, ctx.params[0]);
    const existing = s.memberships.find((m) => m.projectId === ctx.params[0] && m.userId === ctx.params[1]);
    if (!existing) throw new HttpError(404, 'not_found', 'Member not found.');
    if (existing.role === 'admin' && adminCount(s, ctx.params[0]) === 1) throw new HttpError(409, 'last_admin', 'A project needs at least one admin.');
    s.memberships = s.memberships.filter((m) => m !== existing);
    pe(s, ctx.params[0], 'member.changed', ctx.params[1], ctx.user);
    return [200, { removed: ctx.params[1] }] as Result;
  }));

  // ------------------------------------------------------------ processes: design, review, publish
  const reviewState = (p: ProcessRecord) => {
    const latest = p.reviews.filter((r) => r.draftRev === p.draft.rev).at(-1);
    return latest ? latest.decision : 'none';
  };
  route('GET', '/projects/:p/processes', (ctx) => {
    const s = store.read();
    member(s, ctx.params[0], ctx.user);
    return [200, s.processes.filter((p) => p.projectId === ctx.params[0]).map((p) => ({
      id: p.id, name: p.name, draftRev: p.draft.rev, draftAuthor: p.draft.author, savedAt: p.draft.savedAt,
      latestVersion: p.versions.at(-1)?.version ?? null, review: reviewState(p), importedFrom: p.importedFrom ?? null,
      instances: s.instances.filter((i) => i.projectId === p.projectId && i.processId === p.id).length,
    }))];
  });
  route('POST', '/projects/:p/processes', (ctx) => tx((s) => {
    allow(member(s, ctx.params[0], ctx.user), CAN.design, 'create processes');
    writable(s, ctx.params[0]);
    const body = obj(ctx.body);
    const name = str(body.name, 'A process name', 80);
    const template = typeof body.template === 'string' ? body.template : null;
    if (template && !TEMPLATES[template]) throw new HttpError(400, 'invalid_body', `Unknown template. Pick one of ${Object.keys(TEMPLATES).join(', ')}.`);
    s.counters.process += 1;
    const id = `pr${s.counters.process}`;
    const model = template ? { ...TEMPLATES[template](), id, title: name } : blankModel(id, name);
    s.processes.push({ projectId: ctx.params[0], id, name, draft: { rev: 1, model, author: ctx.user, savedAt: now() }, versions: [], reviews: [] });
    pe(s, ctx.params[0], 'process.created', id, ctx.user);
    return [201, { id, name }] as Result;
  }));
  route('GET', '/projects/:p/templates', (ctx) => {
    member(store.read(), ctx.params[0], ctx.user);
    return [200, Object.entries(TEMPLATES).map(([id, make]) => {
      const m = make();
      return { id, title: m.title, nodes: m.nodes.length, roles: [...new Set(m.nodes.map((n) => (n.config as { role?: string } | undefined)?.role).filter(Boolean))] };
    })];
  });

  route('GET', '/projects/:p/processes/:id/draft', (ctx) => {
    const s = store.read();
    member(s, ctx.params[0], ctx.user);
    const p = processOf(s, ctx.params[0], ctx.params[1]);
    return [200, { rev: p.draft.rev, author: p.draft.author, savedAt: p.draft.savedAt, model: p.draft.model }, { ETag: `"${p.draft.rev}"` }];
  });
  route('PUT', '/projects/:p/processes/:id/draft', (ctx) => tx((s) => {
    allow(member(s, ctx.params[0], ctx.user), CAN.design, 'edit drafts');
    writable(s, ctx.params[0]);
    const p = processOf(s, ctx.params[0], ctx.params[1]);
    const ifMatch = String(ctx.req.headers['if-match'] ?? '').replace(/"/g, '');
    if (!ifMatch) throw new HttpError(428, 'precondition_required', 'Send If-Match with the draft revision you edited.');
    if (Number(ifMatch) !== p.draft.rev) {
      throw new HttpError(409, 'stale_draft', `Someone saved revision ${p.draft.rev} after the revision ${ifMatch} you edited.`, [{ currentRev: p.draft.rev, author: p.draft.author }]);
    }
    const model = obj(obj(ctx.body).model) as unknown as ProcessModel;
    if (!Array.isArray(model.nodes) || !Array.isArray(model.edges) || !Array.isArray(model.variables)) {
      throw new HttpError(400, 'invalid_model', 'The model needs nodes, edges and variables.');
    }
    if (model.nodes.length > 500 || model.edges.length > 1000) throw new HttpError(413, 'model_too_large', 'A process may have at most 500 nodes and 1000 edges.');
    try { semanticHash(model); } catch (e) {
      if (e instanceof CanonicalError) throw new HttpError(400, 'invalid_model', e.message, [{ pointer: e.pointer }]);
      throw e;
    }
    p.draft = { rev: p.draft.rev + 1, model: { ...model, id: p.id }, author: ctx.user, savedAt: now() };
    pe(s, ctx.params[0], 'process.saved', p.id, ctx.user);
    return [200, { rev: p.draft.rev, savedAt: p.draft.savedAt }, { ETag: `"${p.draft.rev}"` }] as Result;
  }));
  route('POST', '/projects/:p/processes/:id/validate', (ctx) => {
    const s = store.read();
    member(s, ctx.params[0], ctx.user);
    const p = processOf(s, ctx.params[0], ctx.params[1]);
    const r = compile(p.draft.model);
    return [200, { draftRev: p.draft.rev, ok: r.ok, semanticHash: r.semanticHash, presentationHash: r.presentationHash, diagnostics: r.diagnostics }];
  });

  const modelAt = (p: ProcessRecord, ref: string | null): { label: string; model: ProcessModel } | null => {
    if (ref === null || ref === '') return null;
    if (ref === 'draft') return { label: `draft revision ${p.draft.rev}`, model: p.draft.model };
    const v = p.versions.find((x) => x.version === Number(ref));
    if (!v) throw new HttpError(404, 'not_found', `Version ${ref} not found.`);
    return { label: `version ${v.version}`, model: v.model };
  };
  route('GET', '/projects/:p/processes/:id/diff', (ctx) => {
    const s = store.read();
    member(s, ctx.params[0], ctx.user);
    const p = processOf(s, ctx.params[0], ctx.params[1]);
    const latest = p.versions.at(-1);
    const from = modelAt(p, ctx.url.searchParams.get('from') ?? (latest ? String(latest.version) : null));
    const to = modelAt(p, ctx.url.searchParams.get('to') ?? 'draft')!;
    const d = diffModels(from ? from.model : emptyLike(to.model), to.model);
    return [200, { from: from?.label ?? null, to: to.label, ...d }];
  });
  route('GET', '/projects/:p/processes/:id/review', (ctx) => {
    const s = store.read();
    const m = member(s, ctx.params[0], ctx.user);
    const p = processOf(s, ctx.params[0], ctx.params[1]);
    const r = compile(p.draft.model);
    const latest = p.versions.at(-1);
    const d = diffModels(latest ? latest.model : emptyLike(p.draft.model), p.draft.model);
    const reviews = p.reviews.filter((x) => x.draftRev === p.draft.rev);
    const blockedBy = reviews.filter((x) => x.decision === 'changes_requested' && x.semanticHash === r.semanticHash).at(-1) ?? null;
    const blockers = [
      ...(!r.ok ? ['The compiler rejects this draft.'] : []),
      ...(p.draft.author === ctx.user ? ['You saved this revision, so someone else must review it.'] : []),
      ...(!CAN.publish.includes(m.role) ? [`Your role (${m.role}) cannot publish.`] : []),
      ...(blockedBy ? [`${blockedBy.reviewer} requested changes: ${blockedBy.comment}`] : []),
      ...(latest && !d.semanticChanged ? ['Nothing changed in behaviour since the latest version.'] : []),
    ];
    return [200, {
      processId: p.id, name: p.name, draftRev: p.draft.rev, author: p.draft.author, savedAt: p.draft.savedAt,
      compile: { ok: r.ok, semanticHash: r.semanticHash, presentationHash: r.presentationHash, diagnostics: r.diagnostics },
      against: latest ? { version: latest.version, semanticHash: latest.semanticHash, publishedAt: latest.publishedAt, publishedBy: latest.publishedBy } : null,
      diff: d, reviews, canPublish: blockers.length === 0, blockers,
    }];
  });
  route('POST', '/projects/:p/processes/:id/reviews', (ctx) => tx((s) => {
    allow(member(s, ctx.params[0], ctx.user), CAN.publish, 'review');
    writable(s, ctx.params[0]);
    const p = processOf(s, ctx.params[0], ctx.params[1]);
    const body = obj(ctx.body);
    if (p.draft.author === ctx.user) throw new HttpError(403, 'self_review', 'A different person must review this revision.');
    if (int(body.draftRev, 'draftRev') !== p.draft.rev) throw new HttpError(409, 'stale_draft', `The draft is now revision ${p.draft.rev}. Review it again.`, [{ currentRev: p.draft.rev }]);
    const r = compile(p.draft.model);
    if (body.semanticHash !== r.semanticHash) throw new HttpError(409, 'digest_mismatch', 'The reviewed digest does not match the draft.');
    const decision = body.decision;
    if (decision !== 'approved' && decision !== 'changes_requested') throw new HttpError(400, 'invalid_body', 'decision must be approved or changes_requested.');
    const comment = str(body.comment, 'A comment', 1000, decision === 'changes_requested');
    const review = { draftRev: p.draft.rev, semanticHash: r.semanticHash!, reviewer: ctx.user, decision, comment, at: now() } as const;
    p.reviews.push({ ...review });
    if (p.reviews.length > 200) p.reviews.splice(0, p.reviews.length - 200);
    pe(s, ctx.params[0], 'process.reviewed', p.id, ctx.user);
    return [201, review] as Result;
  }));
  route('POST', '/projects/:p/processes/:id/publish', (ctx) => tx((s) => {
    allow(member(s, ctx.params[0], ctx.user), CAN.publish, 'publish');
    writable(s, ctx.params[0]);
    const p = processOf(s, ctx.params[0], ctx.params[1]);
    const body = obj(ctx.body);
    if (p.draft.author === ctx.user) throw new HttpError(403, 'self_review', 'A different person must review and publish this revision.');
    if (int(body.draftRev, 'draftRev') !== p.draft.rev) throw new HttpError(409, 'stale_draft', `The draft is now revision ${p.draft.rev}. Review it again.`, [{ currentRev: p.draft.rev }]);
    const r = compile(p.draft.model);
    if (body.semanticHash !== r.semanticHash) throw new HttpError(409, 'digest_mismatch', 'The reviewed digest does not match the draft.');
    if (!r.ok || !r.ir) throw new HttpError(422, 'invalid_model', 'The compiler rejected this draft.', r.diagnostics.filter((d) => d.severity === 'error'));
    const asked = p.reviews.filter((x) => x.draftRev === p.draft.rev && x.semanticHash === r.semanticHash && x.decision === 'changes_requested').at(-1);
    if (asked) throw new HttpError(409, 'changes_requested', `${asked.reviewer} requested changes to this revision: ${asked.comment}`);
    const latest = p.versions.at(-1);
    if (latest && latest.semanticHash === r.semanticHash) throw new HttpError(409, 'no_semantic_change', `Version ${latest.version} already has this behaviour. Layout-only edits do not need a new version.`);
    const version = (latest?.version ?? 0) + 1;
    p.versions.push({
      version, model: structuredClone(p.draft.model), ir: r.ir, semanticHash: r.semanticHash!, presentationHash: r.presentationHash!,
      publishedAt: now(), publishedBy: ctx.user, draftRev: p.draft.rev,
    });
    if (!p.reviews.some((x) => x.draftRev === p.draft.rev && x.reviewer === ctx.user && x.decision === 'approved')) {
      p.reviews.push({ draftRev: p.draft.rev, semanticHash: r.semanticHash!, reviewer: ctx.user, decision: 'approved', comment: 'Published', at: now() });
    }
    pe(s, ctx.params[0], 'process.published', p.id, ctx.user);
    return [201, { version, semanticHash: r.semanticHash, presentationHash: r.presentationHash }] as Result;
  }));
  route('GET', '/projects/:p/processes/:id/versions', (ctx) => {
    const s = store.read();
    member(s, ctx.params[0], ctx.user);
    const p = processOf(s, ctx.params[0], ctx.params[1]);
    return [200, p.versions.map(({ version, semanticHash, presentationHash, publishedAt, publishedBy, draftRev }) => ({
      version, semanticHash, presentationHash, publishedAt, publishedBy, draftRev,
      instances: s.instances.filter((i) => i.projectId === p.projectId && i.processId === p.id && i.version === version).length,
    }))];
  });
  route('GET', '/projects/:p/processes/:id/export', (ctx) => {
    const s = store.read();
    member(s, ctx.params[0], ctx.user);
    const p = processOf(s, ctx.params[0], ctx.params[1]);
    const v = ctx.url.searchParams.get('version');
    const model = v ? p.versions.find((x) => x.version === Number(v))?.model : p.draft.model;
    if (!model) throw new HttpError(404, 'not_found', 'Version not found.');
    const stem = `${p.id}-${v ? `v${v}` : `draft${p.draft.rev}`}`;
    if (ctx.url.searchParams.get('format') === 'bpmn') return [200, { contentType: 'application/xml', text: toBpmnXml(model), filename: `${stem}.bpmn` }];
    return [200, model];
  });

  // ------------------------------------------------------------ BPMN import (plan C08)
  route('POST', '/projects/:p/imports', (ctx) => tx((s) => {
    allow(member(s, ctx.params[0], ctx.user), CAN.design, 'import processes');
    writable(s, ctx.params[0]);
    const body = obj(ctx.body);
    if (typeof body.xml !== 'string' || !body.xml) throw new HttpError(400, 'invalid_body', 'Send the BPMN file as the xml string.');
    const result = importBpmn(body.xml, { mapConditionText: body.mapConditionText === true, inferPairs: body.inferPairs !== false });
    metrics.inc('workflowarchitect_imports_total', { outcome: result.ok ? 'ok' : 'rejected' });
    const compiled = result.model ? compile(result.model) : null;
    const report = {
      ok: result.ok, diagnostics: result.diagnostics, stats: result.stats,
      compile: compiled ? { ok: compiled.ok, semanticHash: compiled.semanticHash, diagnostics: compiled.diagnostics } : null,
    };
    if (!result.ok || !result.model) return [422, { code: 'import_rejected', message: 'The file cannot be imported as it is. Nothing was saved.', ...report }] as Result;
    if (body.dryRun === true) return [200, { ...report, preview: { title: result.model.title, nodes: result.model.nodes.length, edges: result.model.edges.length } }] as Result;
    const name = str(body.name ?? result.model.title, 'A process name', 80);
    s.counters.process += 1;
    const id = `pr${s.counters.process}`;
    const warnings = result.diagnostics.filter((d) => d.severity === 'warning').length;
    s.processes.push({
      projectId: ctx.params[0], id, name,
      draft: { rev: 1, model: { ...result.model, id, title: name }, author: ctx.user, savedAt: now() },
      versions: [], reviews: [], importedFrom: { format: 'bpmn', at: now(), by: ctx.user, warnings },
    });
    pe(s, ctx.params[0], 'process.imported', id, ctx.user);
    return [201, { id, name, ...report }] as Result;
  }));

  // ------------------------------------------------------------ scenarios and simulation (plan C13-C14)
  const draftIr = (p: ProcessRecord): CompiledIR => {
    const r = compile(p.draft.model);
    if (!r.ir) throw new HttpError(422, 'invalid_model', 'Fix the compiler errors before simulating.', r.diagnostics.filter((d) => d.severity === 'error'));
    return r.ir;
  };
  route('GET', '/projects/:p/scenarios', (ctx) => {
    const s = store.read();
    member(s, ctx.params[0], ctx.user);
    const processId = ctx.url.searchParams.get('processId');
    return [200, s.scenarios.filter((x) => x.projectId === ctx.params[0] && (!processId || x.processId === processId))];
  });
  route('POST', '/projects/:p/scenarios', (ctx) => tx((s) => {
    allow(member(s, ctx.params[0], ctx.user), CAN.design, 'save scenarios');
    writable(s, ctx.params[0]);
    const body = obj(ctx.body);
    const p = processOf(s, ctx.params[0], String(body.processId ?? ''));
    const ir = draftIr(p);
    const name = str(body.name, 'A scenario name', 80);
    const scenario = { ...defaultScenarioFor(ir), ...(obj(body.scenario ?? {}) as Partial<Scenario>), name } as Scenario;
    try { validateScenario(ir, scenario); } catch (e) {
      if (e instanceof ScenarioError) throw new HttpError(422, 'invalid_scenario', e.message);
      throw e;
    }
    s.counters.scenario += 1;
    const rec = { projectId: ctx.params[0], id: `sc${s.counters.scenario}`, processId: p.id, name, scenario, createdAt: now(), createdBy: ctx.user };
    s.scenarios.push(rec);
    pe(s, ctx.params[0], 'scenario.saved', rec.id, ctx.user);
    return [201, rec] as Result;
  }));
  route('DELETE', '/projects/:p/scenarios/:id', (ctx) => tx((s) => {
    allow(member(s, ctx.params[0], ctx.user), CAN.design, 'delete scenarios');
    writable(s, ctx.params[0]);
    const i = s.scenarios.findIndex((x) => x.projectId === ctx.params[0] && x.id === ctx.params[1]);
    if (i < 0) throw new HttpError(404, 'not_found', 'Scenario not found.');
    s.scenarios.splice(i, 1);
    pe(s, ctx.params[0], 'scenario.deleted', ctx.params[1], ctx.user);
    return [200, { deleted: ctx.params[1] }] as Result;
  }));

  route('POST', '/projects/:p/simulations', (ctx) => tx((s) => {
    allow(member(s, ctx.params[0], ctx.user), CAN.design, 'run simulations');
    const body = obj(ctx.body);
    const p = processOf(s, ctx.params[0], String(body.processId ?? ''));
    const version = int(body.version, 'version');
    let ir: CompiledIR;
    let source: string;
    if (version !== undefined) {
      const v = p.versions.find((x) => x.version === version);
      if (!v) throw new HttpError(404, 'not_found', 'Version not found.');
      ir = v.ir;
      source = `version ${version}`;
    } else {
      ir = draftIr(p);
      source = `draft revision ${p.draft.rev}`;
    }
    let saved: Partial<Scenario> = {};
    const scenarioId = typeof body.scenarioId === 'string' ? body.scenarioId : null;
    if (scenarioId) {
      const sc = s.scenarios.find((x) => x.projectId === ctx.params[0] && x.id === scenarioId);
      if (!sc) throw new HttpError(404, 'not_found', 'Scenario not found.');
      if (sc.processId !== p.id) throw new HttpError(422, 'invalid_scenario', 'That scenario belongs to another process.');
      saved = sc.scenario;
    }
    const scenario = { ...defaultScenarioFor(ir), ...saved, ...(body.scenario && typeof body.scenario === 'object' ? body.scenario as Partial<Scenario> : {}) } as Scenario;
    let result;
    const started = Date.now();
    try { result = simulate(ir, scenario, now); } catch (e) {
      if (e instanceof ScenarioError) throw new HttpError(422, 'invalid_scenario', e.message);
      throw e;
    }
    metrics.observe('workflowarchitect_simulation_ms', {}, Date.now() - started);
    s.counters.simulation += 1;
    const id = `sim${s.counters.simulation}`;
    s.simulations.push({ projectId: ctx.params[0], id, processId: p.id, source, scenarioId, createdAt: now(), createdBy: ctx.user, result });
    if (s.simulations.length > 200) s.simulations.splice(0, s.simulations.length - 200);
    pe(s, ctx.params[0], 'simulation.created', id, ctx.user);
    return [201, { id, source, result }] as Result;
  }));
  route('GET', '/projects/:p/simulations', (ctx) => {
    const s = store.read();
    member(s, ctx.params[0], ctx.user);
    const processId = ctx.url.searchParams.get('processId');
    return [200, s.simulations.filter((x) => x.projectId === ctx.params[0] && (!processId || x.processId === processId)).map((x) => ({
      id: x.id, processId: x.processId, source: x.source, scenarioId: x.scenarioId, name: x.result.scenario.name, seed: x.result.scenario.seed,
      createdAt: x.createdAt, summary: x.result.summary, complete: x.result.complete,
    }))];
  });
  const comparePair = (ctx: Ctx) => {
    const s = store.read();
    member(s, ctx.params[0], ctx.user);
    const get = (id: string | null) => {
      const x = s.simulations.find((r) => r.projectId === ctx.params[0] && r.id === id);
      if (!x) throw new HttpError(404, 'not_found', 'Simulation not found.');
      return x;
    };
    const a = get(ctx.url.searchParams.get('left')), b = get(ctx.url.searchParams.get('right'));
    try {
      return { a, b, cmp: compare(a.result, b.result) };
    } catch (e) {
      if (e instanceof ScenarioError) throw new HttpError(422, 'not_comparable', e.message);
      throw e;
    }
  };
  route('GET', '/projects/:p/simulations/compare', (ctx) => {
    const { a, b, cmp: c } = comparePair(ctx);
    return [200, { left: a.id, right: b.id, leftName: a.result.scenario.name, rightName: b.result.scenario.name, ...c }];
  });
  route('GET', '/projects/:p/simulations/compare.csv', (ctx) => {
    const { a, b, cmp: c } = comparePair(ctx);
    return [200, csv(['metric', 'left_mean', 'right_mean', 'mean_diff', 'median_diff', 'min_diff', 'max_diff', 'paired'],
      c.rows.map((r) => [r.metric, r.left, r.right, r.meanDiff, r.medianDiff, r.minDiff, r.maxDiff, c.paired]), `compare-${a.id}-${b.id}.csv`)];
  });
  route('GET', '/projects/:p/simulations/:id/histogram', (ctx) => {
    const s = store.read();
    member(s, ctx.params[0], ctx.user);
    const x = s.simulations.find((r) => r.projectId === ctx.params[0] && r.id === ctx.params[1]);
    if (!x) throw new HttpError(404, 'not_found', 'Simulation not found.');
    const all = x.result.replications.flatMap((r) => r.cycleTimesMs);
    return [200, { id: x.id, cycle: distribution(all), histogram: histogram(all), replications: x.result.replications.length, note: 'Simulated cycle times across every replication; modeled assumptions, not observed history.' }];
  });
  route('GET', '/projects/:p/simulations/:id', (ctx) => {
    const s = store.read();
    member(s, ctx.params[0], ctx.user);
    const x = s.simulations.find((r) => r.projectId === ctx.params[0] && r.id === ctx.params[1]);
    if (!x) throw new HttpError(404, 'not_found', 'Simulation not found.');
    return [200, x];
  });

  // ------------------------------------------------------------ execution (plan C10-C12)
  route('POST', '/projects/:p/instances', (ctx) => idempotent(ctx, ctx.params[0], 'start', (s) => {
    allow(member(s, ctx.params[0], ctx.user), CAN.start, 'start instances');
    writable(s, ctx.params[0]);
    const body = obj(ctx.body);
    const p = processOf(s, ctx.params[0], String(body.processId ?? ''));
    const wanted = int(body.version, 'version');
    const v = wanted === undefined ? p.versions.at(-1) : p.versions.find((x) => x.version === wanted);
    if (!v) throw new HttpError(409, 'not_published', 'Publish a version of this process first.');
    s.counters.instance += 1;
    const inst = startInstance(v.ir, {
      id: `i${s.counters.instance}`, processId: p.id, version: v.version,
      input: (body.input && typeof body.input === 'object' ? body.input : {}) as Record<string, unknown>, actor: ctx.user, now: now(),
    });
    const stored: StoredInstance = { ...inst, projectId: ctx.params[0] };
    s.instances.push(stored);
    metrics.inc('workflowarchitect_instances_started_total');
    pe(s, ctx.params[0], 'instance.started', stored.id, ctx.user, stored.seq);
    return [201, instanceView(s, stored, true)];
  }));
  route('GET', '/projects/:p/instances', (ctx) => {
    const s = store.read();
    member(s, ctx.params[0], ctx.user);
    const status = ctx.url.searchParams.get('status');
    const limit = Math.min(Math.max(qint(ctx.url, 'limit') ?? 100, 1), 500);
    const sorted = projectInstances(s, ctx.params[0], ctx.url)
      .filter((i) => !status || i.status === status)
      .sort((a, b) => b.startedAt - a.startedAt || cmp(b.id, a.id));
    let start = 0;
    const cursor = ctx.url.searchParams.get('cursor');
    if (cursor) {
      let parsed: unknown;
      try { parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); } catch { throw new HttpError(400, 'invalid_cursor', 'The cursor is not valid.'); }
      if (!Array.isArray(parsed) || typeof parsed[0] !== 'number' || typeof parsed[1] !== 'string') throw new HttpError(400, 'invalid_cursor', 'The cursor is not valid.');
      const [at, id] = parsed as [number, string];
      start = sorted.findIndex((i) => i.startedAt < at || (i.startedAt === at && cmp(i.id, id) < 0));
      if (start < 0) start = sorted.length;
    }
    const page = sorted.slice(start, start + limit);
    const headers: Record<string, string> = { 'X-Total-Count': String(sorted.length) };
    if (start + limit < sorted.length) {
      const last = page.at(-1)!;
      headers['X-Next-Cursor'] = Buffer.from(JSON.stringify([last.startedAt, last.id])).toString('base64url');
    }
    return [200, page.map((i) => instanceView(s, i, false)), headers];
  });
  route('GET', '/projects/:p/instances/:id', (ctx) => {
    const s = store.read();
    member(s, ctx.params[0], ctx.user);
    return [200, instanceView(s, instanceOf(s, ctx.params[0], ctx.params[1]), true)];
  });
  route('GET', '/projects/:p/instances/:id/events', (ctx) => {
    const s = store.read();
    member(s, ctx.params[0], ctx.user);
    const inst = instanceOf(s, ctx.params[0], ctx.params[1]);
    const after = qint(ctx.url, 'after') ?? 0;
    return [200, { instanceId: inst.id, seq: inst.seq, status: inst.status, events: inst.events.filter((e) => e.seq > after) }];
  });
  route('GET', '/projects/:p/instances/:id/audit', (ctx) => {
    const s = store.read();
    member(s, ctx.params[0], ctx.user);
    const inst = instanceOf(s, ctx.params[0], ctx.params[1]);
    const chain = verifyEventChain(inst.events);
    const v = versionOf(s, inst);
    return [200, { instanceId: inst.id, processId: inst.processId, version: inst.version, semanticHash: inst.semanticHash, versionMatches: v.semanticHash === inst.semanticHash, chain }];
  });
  route('POST', '/projects/:p/instances/:id/commands', (ctx) => idempotent(ctx, ctx.params[0], `cmd:${ctx.params[1]}`, (s) => {
    allow(member(s, ctx.params[0], ctx.user), CAN.operate, 'pause, resume or cancel instances');
    const inst = instanceOf(s, ctx.params[0], ctx.params[1]);
    const body = obj(ctx.body);
    const kind = body.kind;
    if (kind !== 'pause' && kind !== 'resume' && kind !== 'cancel') throw new HttpError(400, 'invalid_body', 'kind must be pause, resume or cancel.');
    command(irOf(s, inst), inst, kind, ctx.user, { expectedSeq: int(body.expectedSeq, 'expectedSeq'), reason: typeof body.reason === 'string' ? body.reason : undefined }, now());
    pe(s, ctx.params[0], 'instance.changed', inst.id, ctx.user, inst.seq);
    return [200, instanceView(s, inst, true)];
  }));

  route('GET', '/projects/:p/tasks', (ctx) => {
    const s = store.read();
    const m = member(s, ctx.params[0], ctx.user);
    const actor = actorOf(s, ctx.user);
    const wantAll = ctx.url.searchParams.get('scope') === 'all' || ctx.url.searchParams.get('mine') !== '1';
    const all = wantAll && CAN.seeAllTasks.includes(m.role);
    const out: unknown[] = [];
    for (const inst of s.instances.filter((i) => i.projectId === ctx.params[0])) {
      for (const t of inst.tasks) {
        const live = t.status === 'open' || t.status === 'claimed';
        const mine = t.assignee === actor.id || (t.status === 'open' && actor.roles.includes(t.role));
        if (live && (mine || all)) out.push(taskView(s, inst, t.id));
      }
    }
    return [200, out];
  });
  const taskCommand = (op: 'claim' | 'release' | 'complete' | 'reassign') => (ctx: Ctx) =>
    idempotent(ctx, ctx.params[0], `${op}:${ctx.params[1]}`, (s) => {
      const m = member(s, ctx.params[0], ctx.user);
      writable(s, ctx.params[0]);
      const inst = taskInstance(s, ctx.params[0], ctx.params[1]);
      const ir = irOf(s, inst);
      const body = ctx.body === undefined ? {} : obj(ctx.body);
      const row = int(body.rowVersion, 'rowVersion');
      const actor = actorOf(s, ctx.user);
      if (op === 'claim') claimTask(inst, ctx.params[1], actor, row, now());
      else if (op === 'release') releaseTask(inst, ctx.params[1], actor, row, now());
      else if (op === 'complete') completeTask(ir, inst, ctx.params[1], actor, (body.values ?? {}) as Record<string, unknown>, row, now());
      else {
        allow(m, CAN.operate, 'reassign tasks');
        const to = String(body.to ?? '');
        if (!s.memberships.some((x) => x.projectId === ctx.params[0] && x.userId === to)) throw new HttpError(422, 'ineligible_assignee', `${to || 'That person'} is not a member of this project.`);
        reassignTask(inst, ctx.params[1], ctx.user, actorOf(s, to), typeof body.reason === 'string' ? body.reason : '', row, now());
      }
      metrics.inc('workflowarchitect_task_commands_total', { op });
      pe(s, ctx.params[0], 'instance.changed', inst.id, ctx.user, inst.seq);
      return [200, { task: taskView(s, inst, ctx.params[1]), instance: instanceView(s, inst, false) }];
    });
  route('POST', '/projects/:p/tasks/:id/claim', taskCommand('claim'));
  route('POST', '/projects/:p/tasks/:id/release', taskCommand('release'));
  route('POST', '/projects/:p/tasks/:id/complete', taskCommand('complete'));
  route('POST', '/projects/:p/tasks/:id/reassign', taskCommand('reassign'));

  // ------------------------------------------------------------ live activity (plan C15)
  route('GET', '/projects/:p/events', (ctx) => {
    const s = store.read();
    member(s, ctx.params[0], ctx.user);
    const after = qint(ctx.url, 'after') ?? 0;
    const limit = Math.min(Math.max(qint(ctx.url, 'limit') ?? 200, 1), 1000);
    const mine = s.projectEvents.filter((e) => e.projectId === ctx.params[0]);
    const oldest = mine[0]?.seq ?? 1;
    const page = mine.filter((e) => e.seq > after).slice(0, limit);
    return [200, { head: s.counters.projectEvent[ctx.params[0]] ?? 0, gap: after + 1 < oldest, events: page }];
  });
  route('GET', '/projects/:p/stream', (ctx) => {
    const projectId = ctx.params[0];
    const user = ctx.user;
    const sessionId = ctx.session?.idHash ?? null;
    member(store.read(), projectId, user);
    if ((streams.get(user) ?? 0) >= MAX_STREAMS_PER_USER) throw new HttpError(429, 'too_many_streams', 'Close another live view first.');
    const raw = ctx.req.headers['last-event-id'] ?? ctx.url.searchParams.get('after');
    const lastId = raw === undefined || raw === null || raw === '' ? NaN : Number(raw);
    let cursor = Number.isSafeInteger(lastId) && lastId >= 0 ? lastId : (store.read().counters.projectEvent[projectId] ?? 0);
    return [200, {
      stream: (res: ServerResponse) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        streams.set(user, (streams.get(user) ?? 0) + 1);
        let closed = false;
        let hb: NodeJS.Timeout | null = null;
        const end = () => {
          if (closed) return;
          closed = true;
          listeners.delete(push);
          openStreams.delete(end);
          if (hb) clearInterval(hb);
          streams.set(user, Math.max(0, (streams.get(user) ?? 1) - 1));
          res.end();
        };
        const push = () => {
          if (closed) return;
          const s = store.read();
          const stillMember = s.memberships.some((m) => m.projectId === projectId && m.userId === user);
          const stillActive = s.users.some((u) => u.id === user && u.status === 'active');
          const stillSession = sessionId === null || s.sessions.some((x) => x.idHash === sessionId && x.expiresAt > now());
          if (!stillMember || !stillActive || !stillSession) {
            res.write('event: revoked\ndata: {"reason":"access changed"}\n\n');
            end();
            return;
          }
          const mine = s.projectEvents.filter((e) => e.projectId === projectId);
          if (mine.length && cursor + 1 < mine[0].seq) {
            res.write(`event: reset\ndata: ${JSON.stringify({ oldest: mine[0].seq })}\n\n`);
            cursor = mine[0].seq - 1;
          }
          for (const e of mine) {
            if (e.seq <= cursor) continue;
            res.write(`id: ${e.seq}\nevent: change\ndata: ${JSON.stringify(e)}\n\n`);
            cursor = e.seq;
          }
        };
        res.write('retry: 3000\n\n');
        push();
        if (closed) return;
        listeners.add(push);
        openStreams.add(end);
        hb = setInterval(() => { if (!closed) { res.write(': heartbeat\n\n'); push(); } }, opts.streamHeartbeatMs ?? 15_000);
        hb.unref();
        ctx.req.on('close', end);
        res.on('error', end);
      },
    }];
  });

  // ------------------------------------------------------------ reports and audit (plan C16)
  const nodeInfoFor = (s: Readonly<State>) => (inst: { processId: string; version: number }, nodeId: string) => {
    const projectId = (inst as Partial<StoredInstance>).projectId;
    const p = s.processes.find((x) => x.projectId === projectId && x.id === inst.processId);
    const n = p?.versions.find((v) => v.version === inst.version)?.model.nodes.find((x) => x.id === nodeId);
    return { label: n?.label ?? nodeId, role: (n?.config as { role?: string } | undefined)?.role ?? '' };
  };
  route('GET', '/projects/:p/reports/observed', (ctx) => {
    const s = store.read();
    member(s, ctx.params[0], ctx.user);
    const instances = projectInstances(s, ctx.params[0], ctx.url);
    return [200, observedReport({
      instances, nodeInfo: nodeInfoFor(s), now: now(),
      filter: { processId: ctx.url.searchParams.get('processId'), version: qint(ctx.url, 'version') ?? null, fromMs: qint(ctx.url, 'from') ?? null, toMs: qint(ctx.url, 'to') ?? null },
    })];
  });
  route('GET', '/projects/:p/reports/instances.csv', (ctx) => {
    const s = store.read();
    member(s, ctx.params[0], ctx.user);
    const rows = projectInstances(s, ctx.params[0], ctx.url).sort((a, b) => a.startedAt - b.startedAt || cmp(a.id, b.id)).map((i) => [
      i.id, i.processId, processOf(s, i.projectId, i.processId).name, i.version, i.status, new Date(i.startedAt).toISOString(),
      i.endedAt === null ? '' : new Date(i.endedAt).toISOString(), i.endedAt === null ? '' : i.endedAt - i.startedAt, i.startedBy,
      i.tasks.filter((t) => t.status === 'open' || t.status === 'claimed').length, i.blocked?.code ?? '',
    ]);
    return [200, csv(['instance_id', 'process_id', 'process_name', 'version', 'status', 'started_at', 'ended_at', 'cycle_ms', 'started_by', 'open_tasks', 'blocked_code'], rows, `${ctx.params[0]}-instances.csv`)];
  });
  route('GET', '/projects/:p/reports/tasks.csv', (ctx) => {
    const s = store.read();
    member(s, ctx.params[0], ctx.user);
    const rows: (string | number)[][] = [];
    for (const i of projectInstances(s, ctx.params[0], ctx.url).sort((a, b) => a.startedAt - b.startedAt || cmp(a.id, b.id))) {
      const iv = taskIntervals(i.events);
      for (const t of i.tasks) {
        const x = iv.get(t.id);
        rows.push([t.id, i.id, i.processId, i.version, t.nodeId, t.label, t.role, t.status, t.assignee ?? '', new Date(t.createdAt).toISOString(),
          t.completedAt === null ? '' : new Date(t.completedAt).toISOString(),
          x && x.firstClaim !== null ? x.firstClaim - x.createdAt : '', x ? x.serviceMs : '', x?.reassigned ?? 0]);
      }
    }
    return [200, csv(['task_id', 'instance_id', 'process_id', 'version', 'node_id', 'label', 'role', 'status', 'assignee', 'created_at', 'completed_at', 'wait_ms', 'service_ms', 'reassignments'], rows, `${ctx.params[0]}-tasks.csv`)];
  });
  route('GET', '/projects/:p/audit', (ctx) => {
    const s = store.read();
    member(s, ctx.params[0], ctx.user);
    const list = s.instances.filter((i) => i.projectId === ctx.params[0]).map((i) => {
      const c = verifyEventChain(i.events);
      return { instanceId: i.id, processId: i.processId, version: i.version, events: c.events, ok: c.ok, brokenAt: c.brokenAt, reason: c.reason, head: c.head };
    });
    const processes = s.processes.filter((p) => p.projectId === ctx.params[0]).map((p) => ({
      id: p.id, name: p.name,
      versions: p.versions.map((v) => ({ version: v.version, publishedBy: v.publishedBy, publishedAt: v.publishedAt, semanticHash: v.semanticHash, recompiles: compile(v.model).semanticHash === v.semanticHash })),
      reviews: p.reviews.length,
    }));
    return [200, { ok: list.every((x) => x.ok) && processes.every((p) => p.versions.every((v) => v.recompiles)), instances: list, processes }];
  });

  // ------------------------------------------------------------ timer worker (plan C12)
  const tick = () => tx((s) => {
    let fired = 0;
    const t = now();
    for (const inst of s.instances) {
      if (inst.status !== 'RUNNING' || !inst.timers.some((x) => x.status === 'pending' && x.dueAt <= t)) continue;
      const n = fireDueTimers(irOf(s, inst), inst, t);
      if (n) { fired += n; pe(s, inst.projectId, 'instance.changed', inst.id, null, inst.seq); }
    }
    if (fired) metrics.inc('workflowarchitect_timers_fired_total', {}, fired);
    return fired;
  });

  // ------------------------------------------------------------ identity
  const identify = (req: IncomingMessage): { user: string; session: Session | null } | null => {
    const s = store.read();
    const token = readCookie(req.headers.cookie, SESSION_COOKIE);
    if (token) {
      const idHash = sha256(token);
      const session = s.sessions.find((x) => x.idHash === idHash && x.expiresAt > now());
      const u = session && s.users.find((x) => x.id === session.userId && x.status === 'active');
      if (session && u) return { user: u.id, session };
    }
    if (authMode === 'header') {
      const id = String(req.headers['x-demo-user'] ?? '');
      if (s.users.some((u) => u.id === id && u.status === 'active')) return { user: id, session: null };
    }
    return null;
  };

  // ------------------------------------------------------------ dispatch
  const staticDir = opts.staticDir && existsSync(join(opts.staticDir, 'index.html')) ? resolve(opts.staticDir) : null;

  const server = createServer(async (req, res) => {
    const started = process.hrtime.bigint();
    const requestId = randomUUID();
    const method = req.method ?? 'GET';
    let pattern = 'static';
    let status = 200;
    let user: string | null = null;
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    const finish = () => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      if (pattern !== 'static') {
        metrics.inc('workflowarchitect_http_requests_total', { method, route: pattern, status });
        metrics.observe('workflowarchitect_http_request_ms', { route: pattern }, ms);
      }
      opts.log?.({ ts: new Date().toISOString(), level: status >= 500 ? 'error' : 'info', requestId, method, route: pattern, status, ms: Math.round(ms * 10) / 10, user });
    };
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (!url.pathname.startsWith('/api/')) { serveStatic(res, staticDir, url.pathname); finish(); return; }
      pattern = 'unmatched';
      if (method !== 'GET' && method !== 'HEAD') {
        const origin = req.headers.origin;
        let bad = false;
        if (origin) { try { bad = origin === 'null' || new URL(origin).host !== req.headers.host; } catch { bad = true; } }
        if (bad) throw new HttpError(403, 'bad_origin', 'Cross-origin writes are not allowed.');
        if (req.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, 'bad_origin', 'Cross-site writes are not allowed.');
      }
      const hit = router.match(method, url.pathname);
      if (!hit) throw new HttpError(404, 'not_found', 'No such route.');
      if (hit === 'method') throw new HttpError(405, 'method_not_allowed', 'Method not allowed.');
      pattern = hit.pattern;
      let who: { user: string; session: Session | null } = { user: '', session: null };
      if (!OPEN.has(url.pathname)) {
        const id = identify(req);
        if (!id) throw new HttpError(401, 'unauthenticated', authMode === 'header' ? 'Sign in, or pick a demo user (X-Demo-User header).' : 'Sign in first.');
        who = id;
        user = id.user;
        if (method !== 'GET' && id.session) {
          const sent = String(req.headers['x-csrf-token'] ?? '');
          if (!sent || !safeEqual(sent, id.session.csrf)) throw new HttpError(403, 'csrf', 'The security token is missing or out of date. Reload the page.');
        }
      }
      const body = method === 'GET' ? undefined : await readJson(req);
      const ip = req.socket.remoteAddress ?? 'unknown';
      const out = await hit.handler({ req, url, params: hit.params, user: who.user, session: who.session, body, requestId, ip });
      status = out[0];
      const payload = out[1];
      const headers = out[2] ?? {};
      if (isStream(payload)) {
        for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
        payload.stream(res);
        finish();
        return;
      }
      if (isText(payload)) sendText(res, status, payload, headers);
      else sendJson(res, status, payload, headers);
    } catch (e) {
      const err = e instanceof HttpError ? e
        : e instanceof RuntimeError ? new HttpError(e.status, e.code, e.message)
        : null;
      if (err) {
        status = err.status;
        sendJson(res, err.status, { code: err.code, message: err.message, requestId, details: err.details }, err.headers);
      } else {
        status = 500;
        console.error(`[${requestId}]`, e);
        sendJson(res, 500, { code: 'internal', message: 'Something went wrong. The request id is in the server log.', requestId, details: [] });
      }
    }
    finish();
  });

  let timer: NodeJS.Timeout | null = null;
  const interval = opts.timerIntervalMs ?? 1000;
  if (interval > 0) {
    void tick(); // recover timers that fell due while the server was down
    timer = setInterval(() => { void tick().catch((e) => console.error('timer worker', e)); }, interval);
    timer.unref();
  }
  const close = () => new Promise<void>((done) => {
    if (timer) clearInterval(timer);
    for (const end of [...openStreams]) end();
    server.close(() => done());
    server.closeAllConnections?.();
  });
  return { server, store, metrics, tick, close, routes: () => router.list() };
}
