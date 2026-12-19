// Stand-in for PostgreSQL: one JSON document, replaced atomically on every commit.
// Commands run one at a time; each works on a copy and only a successful command is saved,
// which gives the all-or-nothing behaviour the plan gets from database transactions.
// The document carries a schema number and is upgraded by ordered migrations on load,
// mirroring the plan's "ordered SQL migrations" (S04 / Data, C18).
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  compile, eventHash, semanticHash, sha256Hex, verifyEventChain,
  type CompiledIR, type Instance, type ProcessModel, type Scenario, type SimulationResult,
} from '../core/index.js';

export type ProjectRole = 'admin' | 'designer' | 'reviewer' | 'participant' | 'observer';
export const PROJECT_ROLES: ProjectRole[] = ['admin', 'designer', 'reviewer', 'participant', 'observer'];

export interface User {
  id: string;
  name: string;
  /** roles that make someone eligible for human tasks */
  taskRoles: string[];
  /** scrypt$N$r$p$salt$hash, or null when the account cannot sign in yet */
  passwordHash: string | null;
  status: 'active' | 'disabled';
}

export interface Project {
  id: string;
  name: string;
  archived: boolean;
  createdAt: number;
}

export interface Membership {
  projectId: string;
  userId: string;
  role: ProjectRole;
  /** bumped on every role change; live event streams re-check it */
  rev: number;
}

export interface PublishedVersion {
  version: number;
  model: ProcessModel;
  ir: CompiledIR;
  semanticHash: string;
  presentationHash: string;
  publishedAt: number;
  publishedBy: string;
  draftRev: number;
}

export interface Review {
  draftRev: number;
  semanticHash: string;
  reviewer: string;
  decision: 'approved' | 'changes_requested';
  comment: string;
  at: number;
}

export interface ProcessRecord {
  projectId: string;
  id: string;
  name: string;
  draft: { rev: number; model: ProcessModel; author: string; savedAt: number };
  versions: PublishedVersion[];
  reviews: Review[];
  importedFrom?: { format: 'bpmn'; at: number; by: string; warnings: number };
}

export interface StoredInstance extends Instance {
  projectId: string;
}

export interface SimulationRecord {
  projectId: string;
  id: string;
  processId: string;
  source: string;
  scenarioId: string | null;
  createdAt: number;
  createdBy: string;
  result: SimulationResult;
}

export interface ScenarioRecord {
  projectId: string;
  id: string;
  processId: string;
  name: string;
  scenario: Scenario;
  createdAt: number;
  createdBy: string;
}

export interface Receipt {
  projectId: string;
  actor: string;
  key: string;
  bodyDigest: string;
  status: number;
  response: unknown;
  createdAt: number;
}

export interface Session {
  /** sha256 of the cookie value; the raw value is never stored */
  idHash: string;
  userId: string;
  csrf: string;
  createdAt: number;
  expiresAt: number;
}

export interface ProjectEvent {
  projectId: string;
  seq: number;
  kind: string;
  objectId: string;
  actor: string | null;
  ts: number;
  /** instance event sequence, for monitors that reconcile */
  instanceSeq?: number;
}

export interface State {
  schema: number;
  users: User[];
  projects: Project[];
  memberships: Membership[];
  processes: ProcessRecord[];
  instances: StoredInstance[];
  simulations: SimulationRecord[];
  scenarios: ScenarioRecord[];
  receipts: Receipt[];
  sessions: Session[];
  projectEvents: ProjectEvent[];
  counters: { project: number; process: number; instance: number; simulation: number; scenario: number; projectEvent: Record<string, number> };
  migrations: { version: number; name: string; at: number }[];
}

export const SCHEMA = 2;

export function emptyState(): State {
  return {
    schema: SCHEMA,
    users: [],
    projects: [],
    memberships: [],
    processes: [],
    instances: [],
    simulations: [],
    scenarios: [],
    receipts: [],
    sessions: [],
    projectEvents: [],
    counters: { project: 0, process: 0, instance: 0, simulation: 0, scenario: 0, projectEvent: {} },
    migrations: [{ version: SCHEMA, name: 'fresh install', at: 0 }],
  };
}

type Legacy = Record<string, unknown> & { schema: number };

/** Ordered migrations. Each takes the document at version N-1 and returns version N. */
export const MIGRATIONS: { version: number; name: string; up: (s: Legacy) => Legacy }[] = [
  {
    version: 2,
    name: 'sessions, reviews, scenarios, project events, event hash chain',
    up: (s) => {
      const users = (s.users as (User & { passwordHash?: string | null; status?: string })[]).map((u) => ({ ...u, passwordHash: u.passwordHash ?? null, status: u.status ?? 'active' }));
      const memberships = (s.memberships as Membership[]).map((m) => ({ ...m, rev: m.rev ?? 1 }));
      const processes = (s.processes as ProcessRecord[]).map((p) => ({ ...p, reviews: p.reviews ?? [] }));
      const simulations = (s.simulations as SimulationRecord[]).map((x) => ({ ...x, scenarioId: x.scenarioId ?? null }));
      // beta 0.1 events had no hash chain: backfill it so later edits become detectable
      const instances = (s.instances as StoredInstance[]).map((inst) => {
        let prev = '';
        const events = inst.events.map((e) => {
          const out = { ...e, prev };
          out.hash = eventHash(out);
          prev = out.hash;
          return out;
        });
        return { ...inst, events };
      });
      const counters = { ...(s.counters as Record<string, unknown>), scenario: 0, projectEvent: {} };
      return { ...s, schema: 2, users, memberships, processes, simulations, instances, scenarios: [], sessions: [], projectEvents: [], counters };
    },
  },
];

export function migrate(doc: Legacy, now: number): State {
  if (typeof doc.schema !== 'number' || doc.schema < 1) throw new Error('not a WorkflowArchitect data file');
  if (doc.schema > SCHEMA) throw new Error(`data file schema ${doc.schema} is newer than this build (${SCHEMA}); upgrade the software first`);
  let cur = doc;
  const applied = [...((doc.migrations as State['migrations'] | undefined) ?? [{ version: 1, name: 'beta 0.1 install', at: 0 }])];
  for (const m of MIGRATIONS) {
    if (cur.schema >= m.version) continue;
    if (cur.schema !== m.version - 1) throw new Error(`no migration path from schema ${cur.schema} to ${m.version}`);
    cur = m.up(cur);
    applied.push({ version: m.version, name: m.name, at: now });
  }
  return { ...(cur as unknown as State), migrations: applied };
}

// ---------------------------------------------------------------- integrity checks

export interface IntegrityIssue {
  code: string;
  message: string;
}

/**
 * Checks a state before it is trusted (restore, startup). Plan C18: "validate foreign keys,
 * revision digests, event seq and ready timers before switching".
 */
export function verifyState(s: State): IntegrityIssue[] {
  const issues: IntegrityIssue[] = [];
  const add = (code: string, message: string) => { if (issues.length < 200) issues.push({ code, message }); };
  const users = new Set(s.users.map((u) => u.id));
  const projects = new Set(s.projects.map((p) => p.id));
  for (const m of s.memberships) {
    if (!projects.has(m.projectId)) add('fk_membership_project', `Membership of ${m.userId} names missing project ${m.projectId}`);
    if (!users.has(m.userId)) add('fk_membership_user', `Membership in ${m.projectId} names missing user ${m.userId}`);
  }
  for (const p of s.processes) {
    if (!projects.has(p.projectId)) add('fk_process_project', `Process ${p.id} names missing project ${p.projectId}`);
    for (const v of p.versions) {
      const actual = semanticHash(v.model);
      if (actual !== v.semanticHash) add('revision_digest', `Process ${p.id} version ${v.version}: stored digest does not match its model`);
      if (v.ir.semanticHash !== v.semanticHash) add('revision_ir', `Process ${p.id} version ${v.version}: compiled IR is for another digest`);
    }
    const nums = p.versions.map((v) => v.version);
    if (nums.some((n, i) => n !== i + 1)) add('revision_sequence', `Process ${p.id}: versions are not numbered 1..n`);
  }
  for (const inst of s.instances) {
    const p = s.processes.find((x) => x.projectId === inst.projectId && x.id === inst.processId);
    const v = p?.versions.find((x) => x.version === inst.version);
    if (!v) { add('fk_instance_version', `Instance ${inst.id} is pinned to a missing version`); continue; }
    if (v.semanticHash !== inst.semanticHash) add('instance_digest', `Instance ${inst.id} digest differs from its pinned version`);
    const chain = verifyEventChain(inst.events);
    if (!chain.ok) add('event_chain', `Instance ${inst.id}: event ${chain.brokenAt}: ${chain.reason}`);
    if (inst.events.length && inst.events.at(-1)!.seq !== inst.seq) add('event_seq', `Instance ${inst.id}: last event is not the instance sequence`);
    for (const t of inst.timers) {
      const tok = inst.tokens.find((x) => x.id === t.tokenId);
      if (t.status === 'pending' && (!tok || tok.status !== 'waiting' || tok.nodeId !== t.nodeId)) add('timer_token', `Instance ${inst.id}: pending timer ${t.id} has no waiting token`);
    }
    for (const t of inst.tasks) {
      if ((t.status === 'open' || t.status === 'claimed') && !['RUNNING', 'PAUSED', 'BLOCKED'].includes(inst.status)) add('task_state', `Instance ${inst.id} is ${inst.status} but task ${t.id} is still ${t.status}`);
    }
  }
  return issues;
}

// ---------------------------------------------------------------- backup format

export interface BackupFile {
  format: 'workflowarchitect-backup';
  formatVersion: 1;
  createdAt: number;
  schema: number;
  /** sha256 of the canonical state, checked before restore */
  stateSha256: string;
  counts: { projects: number; processes: number; versions: number; instances: number; events: number };
  state: State;
}

/** Sorted-key JSON for checksums over stored state. Unlike canonical model JSON it allows the
 *  fractional numbers that simulation results contain. */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, (v as Record<string, unknown>)[k]]))
    : v));
}

export function makeBackup(s: State, now: number): BackupFile {
  // sessions are deliberately not backed up: restoring must not resurrect sign-ins
  const state: State = { ...structuredClone(s), sessions: [], receipts: [] };
  return {
    format: 'workflowarchitect-backup',
    formatVersion: 1,
    createdAt: now,
    schema: state.schema,
    stateSha256: sha256Hex(stableJson(state)),
    counts: {
      projects: state.projects.length,
      processes: state.processes.length,
      versions: state.processes.reduce((a, p) => a + p.versions.length, 0),
      instances: state.instances.length,
      events: state.instances.reduce((a, i) => a + i.events.length, 0),
    },
    state,
  };
}

export function checkBackup(b: BackupFile, now = Date.now()): { ok: boolean; issues: IntegrityIssue[]; state: State | null } {
  if (!b || b.format !== 'workflowarchitect-backup' || b.formatVersion !== 1) return { ok: false, issues: [{ code: 'format', message: 'Not a WorkflowArchitect backup file' }], state: null };
  const actual = sha256Hex(stableJson(b.state));
  if (actual !== b.stateSha256) return { ok: false, issues: [{ code: 'checksum', message: 'The backup checksum does not match its contents' }], state: null };
  let state: State;
  try { state = migrate(b.state as unknown as Legacy, now); } catch (e) {
    return { ok: false, issues: [{ code: 'schema', message: (e as Error).message }], state: null };
  }
  const issues = verifyState(state);
  // a recompile must still accept every published version
  for (const p of state.processes) for (const v of p.versions) {
    if (!compile(v.model).ok) issues.push({ code: 'revision_compile', message: `Process ${p.id} version ${v.version} no longer compiles` });
  }
  return { ok: issues.length === 0, issues, state };
}

// ---------------------------------------------------------------- the store

export class Store {
  private state: State;
  private readonly file: string | null;
  private queue: Promise<unknown> = Promise.resolve();
  readonly loadedSchema: number;
  readonly migratedOnLoad: boolean;

  /** dataDir null keeps everything in memory (tests). */
  constructor(dataDir: string | null, seed: (s: State) => void, now = Date.now()) {
    this.file = dataDir ? join(dataDir, 'workflowarchitect.json') : null;
    if (this.file && existsSync(this.file)) {
      const doc = JSON.parse(readFileSync(this.file, 'utf8')) as Legacy;
      this.loadedSchema = doc.schema;
      this.state = migrate(doc, now);
      this.migratedOnLoad = this.loadedSchema !== this.state.schema;
      if (this.migratedOnLoad) {
        writeFileSync(`${this.file}.schema${this.loadedSchema}.bak`, JSON.stringify(doc), { mode: 0o600 });
        this.persist();
      }
    } else {
      this.state = emptyState();
      seed(this.state);
      this.loadedSchema = SCHEMA;
      this.migratedOnLoad = false;
      if (dataDir) mkdirSync(dataDir, { recursive: true });
      this.persist();
    }
  }

  read(): Readonly<State> {
    return this.state;
  }

  /** Runs fn on a copy; commits and saves only if fn returns without throwing. */
  transact<T>(fn: (draft: State) => T): Promise<T> {
    const run = async () => {
      const draft = structuredClone(this.state);
      const result = fn(draft);
      this.state = draft;
      this.persist();
      return result;
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => undefined);
    return p;
  }

  /** Replaces the whole state (restore). The caller must have verified it. */
  replace(next: State): Promise<void> {
    return this.transact((s) => { Object.assign(s, structuredClone(next)); });
  }

  private persist(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}
