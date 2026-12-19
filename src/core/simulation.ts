// Discrete-event simulation (plan C13-C14, S04 "Discrete-event model" and "Metric definitions").
// A scenario estimate, not a prediction: it models role queues, service times and routing weights.
import { cmp, delayConfig, humanConfig } from './model.js';
import type { CompiledIR } from './compiler.js';

export type Dist =
  | { kind: 'constant'; ms: number }
  | { kind: 'uniform'; minMs: number; maxMs: number }
  | { kind: 'triangular'; minMs: number; modeMs: number; maxMs: number };

export interface Scenario {
  name: string;
  seed: number;
  replications: number;
  horizonMs: number;
  arrivals: { kind: 'explicit'; timesMs: number[] } | { kind: 'interval'; count: number; gap: Dist };
  /** servers per role, at least 1 */
  capacities: Record<string, number>;
  /** service time per human node; nodes without an entry take 0 ms */
  durations: Record<string, Dist>;
  /** weight per exclusive-split edge id; edges without a weight get 0 */
  branchWeights: Record<string, number>;
}

export const SIM_LIMITS = { maxArrivals: 10_000, maxReplications: 20, maxEvents: 1_000_000, maxWallMs: 120_000 };

export interface RoleStats {
  role: string;
  capacity: number;
  tasks: number;
  meanWaitMs: number | null;
  p95WaitMs: number | null;
  utilization: number;
  peakQueue: number;
}

export interface ReplicationResult {
  replication: number;
  complete: boolean;
  stopReason: 'horizon' | 'drained' | 'event_cap' | 'time_budget';
  events: number;
  arrived: number;
  completed: number;
  unfinished: number;
  cycleTimesMs: number[];
  meanCycleMs: number | null;
  p50CycleMs: number | null;
  p95CycleMs: number | null;
  throughputPerHour: number;
  roles: RoleStats[];
  /** mean wait per human node, for the graph overlay */
  nodeWaitMs: Record<string, number>;
  traceDigest: string;
}

export interface SimulationResult {
  scenario: Scenario;
  semanticHash: string;
  complete: boolean;
  replications: ReplicationResult[];
  summary: {
    completed: number;
    unfinished: number;
    meanCycleMs: number | null;
    p95CycleMs: number | null;
    roles: RoleStats[];
    bottleneck: string | null;
  };
}

export class ScenarioError extends Error {
  constructor(message: string) {
    super(message);
  }
}

// ---------------------------------------------------------------- randomness
// mulberry32 seeded from an FNV-1a hash of the stream identity. Draws depend only on
// (seed, replication, purpose, case, node, activation), never on event order, so two
// scenarios with the same seed see the same random numbers (paired comparison).

function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function uniform01(...parts: (string | number)[]): number {
  let a = fnv1a(parts.join('|'));
  a = (a + 0x6d2b79f5) >>> 0;
  let t = a;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

export function sample(d: Dist, u: number): number {
  switch (d.kind) {
    case 'constant':
      return d.ms;
    case 'uniform':
      return Math.round(d.minMs + u * (d.maxMs - d.minMs));
    case 'triangular': {
      const { minMs: a, modeMs: c, maxMs: b } = d;
      if (b === a) return a;
      const f = (c - a) / (b - a);
      const x = u < f ? a + Math.sqrt(u * (b - a) * (c - a)) : b - Math.sqrt((1 - u) * (b - a) * (b - c));
      return Math.round(x);
    }
  }
}

function checkDist(d: Dist, where: string): void {
  const ok = (n: number) => Number.isSafeInteger(n) && n >= 0;
  const bad = () => { throw new ScenarioError(`${where}: durations are whole, non-negative milliseconds`); };
  if (d.kind === 'constant') { if (!ok(d.ms)) bad(); return; }
  if (d.kind === 'uniform') { if (!ok(d.minMs) || !ok(d.maxMs) || d.minMs > d.maxMs) bad(); return; }
  if (d.kind === 'triangular') {
    if (!ok(d.minMs) || !ok(d.modeMs) || !ok(d.maxMs) || !(d.minMs <= d.modeMs && d.modeMs <= d.maxMs)) bad();
    return;
  }
  throw new ScenarioError(`${where}: unknown distribution`);
}

export function validateScenario(ir: CompiledIR, s: Scenario): void {
  if (!Number.isSafeInteger(s.seed)) throw new ScenarioError('seed must be a whole number');
  if (!Number.isSafeInteger(s.replications) || s.replications < 1 || s.replications > SIM_LIMITS.maxReplications) {
    throw new ScenarioError(`replications must be 1-${SIM_LIMITS.maxReplications}`);
  }
  if (!Number.isSafeInteger(s.horizonMs) || s.horizonMs <= 0) throw new ScenarioError('horizon must be a positive whole number of ms');
  if (s.arrivals.kind === 'explicit') {
    if (s.arrivals.timesMs.length > SIM_LIMITS.maxArrivals) throw new ScenarioError('too many arrivals');
    for (const t of s.arrivals.timesMs) if (!Number.isSafeInteger(t) || t < 0) throw new ScenarioError('arrival times are whole, non-negative ms');
  } else {
    if (!Number.isSafeInteger(s.arrivals.count) || s.arrivals.count < 0 || s.arrivals.count > SIM_LIMITS.maxArrivals) {
      throw new ScenarioError(`arrival count must be 0-${SIM_LIMITS.maxArrivals}`);
    }
    checkDist(s.arrivals.gap, 'arrival gap');
  }
  for (const node of Object.values(ir.nodesById)) {
    if (node.kind !== 'human') continue;
    const role = humanConfig(node).role;
    const cap = s.capacities[role];
    if (!Number.isSafeInteger(cap) || cap < 1 || cap > 1000) throw new ScenarioError(`role '${role}' needs a capacity of 1-1000`);
    const d = s.durations[node.id];
    if (d) checkDist(d, `duration of '${node.id}'`);
  }
  for (const node of Object.values(ir.nodesById)) {
    if (node.kind !== 'xorSplit') continue;
    const weights = ir.outgoingById[node.id].map((e) => s.branchWeights[e] ?? 0);
    if (weights.some((w) => typeof w !== 'number' || !Number.isFinite(w) || w < 0)) throw new ScenarioError(`weights on '${node.id}' must be non-negative`);
    if (Math.abs(weights.reduce((a, b) => a + b, 0) - 1) > 1e-6) throw new ScenarioError(`weights on '${node.id}' must add up to 1`);
  }
}

// ---------------------------------------------------------------- event calendar

interface Ev {
  time: number;
  /** completions and releases first, then timer wakes, then arrivals */
  phase: number;
  seq: number;
  kind: 'complete' | 'wake' | 'arrive';
  caseId: number;
  tok: number;
}

class Heap {
  private a: Ev[] = [];
  get size() { return this.a.length; }
  private less(x: Ev, y: Ev) {
    return x.time !== y.time ? x.time < y.time : x.phase !== y.phase ? x.phase < y.phase : x.seq < y.seq;
  }
  push(e: Ev) {
    const a = this.a;
    a.push(e);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.less(a[i], a[p])) break;
      [a[i], a[p]] = [a[p], a[i]];
      i = p;
    }
  }
  pop(): Ev | undefined {
    const a = this.a;
    if (!a.length) return undefined;
    const top = a[0];
    const last = a.pop()!;
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < a.length && this.less(a[l], a[m])) m = l;
        if (r < a.length && this.less(a[r], a[m])) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m], a[i]];
        i = m;
      }
    }
    return top;
  }
  peek() { return this.a[0]; }
}

interface SimToken {
  id: number;
  caseId: number;
  node: string;
  /** stack of open fork ids */
  frames: number[];
  activation: number;
}

interface Queued {
  tok: SimToken;
  enqueuedAt: number;
}

export function simulate(ir: CompiledIR, scenario: Scenario, clock: () => number = () => Date.now()): SimulationResult {
  validateScenario(ir, scenario);
  const reps: ReplicationResult[] = [];
  const began = clock();
  for (let r = 0; r < scenario.replications; r++) {
    reps.push(replicate(ir, scenario, r, () => clock() - began > SIM_LIMITS.maxWallMs));
  }
  return { scenario, semanticHash: ir.semanticHash, complete: reps.every((x) => x.complete), replications: reps, summary: summarize(scenario, reps) };
}

function arrivalTimes(s: Scenario, rep: number): number[] {
  if (s.arrivals.kind === 'explicit') return [...s.arrivals.timesMs].sort((a, b) => a - b);
  const out: number[] = [];
  let t = 0;
  for (let i = 0; i < s.arrivals.count; i++) {
    if (i > 0) t += sample(s.arrivals.gap, uniform01(s.seed, rep, 'arrival', i));
    out.push(t);
  }
  return out;
}

function replicate(ir: CompiledIR, s: Scenario, rep: number, overBudget: () => boolean): ReplicationResult {
  const heap = new Heap();
  let seq = 0;
  const tokens = new Map<number, SimToken>();
  let nextTok = 1;
  let nextFork = 1;
  const forks = new Map<number, { remaining: number; join: string; parentFrames: number[] }>();
  const caseStart = new Map<number, number>();
  const caseEnd = new Map<number, number>();

  const roles = new Map<string, { capacity: number; busy: number; queue: Queued[]; waits: number[]; busyMs: number; peak: number }>();
  for (const node of Object.values(ir.nodesById)) {
    if (node.kind === 'human') {
      const role = humanConfig(node).role;
      if (!roles.has(role)) roles.set(role, { capacity: s.capacities[role], busy: 0, queue: [], waits: [], busyMs: 0, peak: 0 });
    }
  }
  const inService = new Map<number, { role: string; start: number }>();
  const nodeWaits = new Map<string, number[]>();
  const trace: string[] = [];
  let events = 0;
  let lastEventTime = 0;
  let stop: ReplicationResult['stopReason'] = 'drained';

  const schedule = (time: number, phase: number, kind: Ev['kind'], caseId: number, tok: number) => {
    heap.push({ time, phase, seq: seq++, kind, caseId, tok });
  };

  const times = arrivalTimes(s, rep);
  times.forEach((t, i) => schedule(t, 2, 'arrive', i + 1, 0));

  const startService = (tok: SimToken, role: string, now: number, enqueuedAt: number) => {
    const r = roles.get(role)!;
    r.busy += 1;
    const wait = now - enqueuedAt;
    r.waits.push(wait);
    if (!nodeWaits.has(tok.node)) nodeWaits.set(tok.node, []);
    nodeWaits.get(tok.node)!.push(wait);
    const d = s.durations[tok.node];
    const service = d ? sample(d, uniform01(s.seed, rep, 'service', tok.caseId, tok.node, tok.activation)) : 0;
    inService.set(tok.id, { role, start: now });
    schedule(now + service, 0, 'complete', tok.caseId, tok.id);
  };

  // Moves a token through zero-time nodes until it waits, finishes or is absorbed by a join.
  const flow = (tok: SimToken, now: number) => {
    for (let guard = 0; guard < 10_000; guard++) {
      const node = ir.nodesById[tok.node];
      const outs = ir.outgoingById[node.id];
      const go = (edgeId: string) => { tok.node = ir.edgesById[edgeId].to; tok.activation += 1; };
      switch (node.kind) {
        case 'start': case 'assignment': case 'xorJoin':
          go(outs[0]);
          continue;
        case 'end':
          caseEnd.set(tok.caseId, now);
          tokens.delete(tok.id);
          trace.push(`${now}:end:${tok.caseId}`);
          return;
        case 'human': {
          const role = humanConfig(node).role;
          const r = roles.get(role)!;
          if (r.busy < r.capacity) startService(tok, role, now, now);
          else {
            r.queue.push({ tok, enqueuedAt: now });
            r.peak = Math.max(r.peak, r.queue.length);
          }
          return;
        }
        case 'delay':
          schedule(now + delayConfig(node).durationMs, 1, 'wake', tok.caseId, tok.id);
          return;
        case 'xorSplit': {
          const u = uniform01(s.seed, rep, 'route', tok.caseId, node.id, tok.activation);
          let acc = 0;
          let chosen = outs[outs.length - 1];
          for (const e of outs) {
            acc += s.branchWeights[e] ?? 0;
            if (u < acc) { chosen = e; break; }
          }
          go(chosen);
          continue;
        }
        case 'andSplit': {
          const forkId = nextFork++;
          forks.set(forkId, { remaining: outs.length, join: node.pairId!, parentFrames: tok.frames });
          tokens.delete(tok.id);
          for (const e of outs) {
            const child: SimToken = { id: nextTok++, caseId: tok.caseId, node: ir.edgesById[e].to, frames: [...tok.frames, forkId], activation: tok.activation + 1 };
            tokens.set(child.id, child);
            flow(child, now);
          }
          return;
        }
        case 'andJoin': {
          const forkId = tok.frames[tok.frames.length - 1];
          const f = forks.get(forkId)!;
          tokens.delete(tok.id);
          f.remaining -= 1;
          if (f.remaining > 0) return;
          forks.delete(forkId);
          const merged: SimToken = { id: nextTok++, caseId: tok.caseId, node: node.id, frames: f.parentFrames, activation: tok.activation };
          tokens.set(merged.id, merged);
          merged.node = ir.edgesById[outs[0]].to;
          merged.activation += 1;
          tok = merged;
          continue;
        }
      }
    }
  };

  while (heap.size) {
    const ev = heap.peek()!;
    if (ev.time > s.horizonMs) { stop = 'horizon'; break; }
    if (events >= SIM_LIMITS.maxEvents) { stop = 'event_cap'; break; }
    if ((events & 1023) === 0 && overBudget()) { stop = 'time_budget'; break; }
    heap.pop();
    events++;
    lastEventTime = ev.time;
    if (ev.kind === 'arrive') {
      const tok: SimToken = { id: nextTok++, caseId: ev.caseId, node: ir.entry, frames: [], activation: 1 };
      tokens.set(tok.id, tok);
      caseStart.set(ev.caseId, ev.time);
      trace.push(`${ev.time}:arrive:${ev.caseId}`);
      flow(tok, ev.time);
    } else if (ev.kind === 'wake') {
      const tok = tokens.get(ev.tok)!;
      tok.node = ir.edgesById[ir.outgoingById[tok.node][0]].to;
      tok.activation += 1;
      flow(tok, ev.time);
    } else {
      const tok = tokens.get(ev.tok)!;
      const svc = inService.get(tok.id)!;
      inService.delete(tok.id);
      const r = roles.get(svc.role)!;
      r.busy -= 1;
      r.busyMs += ev.time - svc.start;
      trace.push(`${ev.time}:done:${tok.caseId}:${tok.node}`);
      const next = r.queue.shift();
      if (next) startService(next.tok, svc.role, ev.time, next.enqueuedAt);
      tok.node = ir.edgesById[ir.outgoingById[tok.node][0]].to;
      tok.activation += 1;
      flow(tok, ev.time);
    }
  }
  // Utilization uses the horizon as observation window (plan S04 analytics). Servers still
  // busy when the run stops are clipped to the stop time.
  const horizon = s.horizonMs;
  const stoppedAt = stop === 'horizon' ? horizon : Math.min(horizon, lastEventTime);
  for (const svc of inService.values()) roles.get(svc.role)!.busyMs += Math.max(0, stoppedAt - svc.start);

  const cycles = [...caseEnd.entries()].sort((a, b) => a[0] - b[0]).map(([id, end]) => end - caseStart.get(id)!);
  const arrived = caseStart.size;
  const completed = caseEnd.size;
  const span = horizon;
  const roleStats: RoleStats[] = [...roles.entries()].sort((a, b) => cmp(a[0], b[0])).map(([role, r]) => ({
    role,
    capacity: r.capacity,
    tasks: r.waits.length,
    meanWaitMs: mean(r.waits),
    p95WaitMs: nearestRank(r.waits, 0.95),
    utilization: Math.min(1, r.busyMs / (r.capacity * span)),
    peakQueue: r.peak,
  }));
  return {
    replication: rep,
    complete: stop === 'horizon' || stop === 'drained',
    stopReason: stop,
    events,
    arrived,
    completed,
    unfinished: arrived - completed,
    cycleTimesMs: cycles,
    meanCycleMs: mean(cycles),
    p50CycleMs: nearestRank(cycles, 0.5),
    p95CycleMs: nearestRank(cycles, 0.95),
    throughputPerHour: (completed / span) * 3_600_000,
    roles: roleStats,
    nodeWaitMs: Object.fromEntries([...nodeWaits.entries()].sort((a, b) => cmp(a[0], b[0])).map(([k, v]) => [k, Math.round(mean(v) ?? 0)])),
    traceDigest: digestTrace(trace),
  };
}

function digestTrace(lines: string[]): string {
  return fnv1a(lines.join('\n')).toString(16).padStart(8, '0');
}

export function mean(xs: number[]): number | null {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

/** Nearest-rank percentile: sort, take index ceil(p*n)-1. Empty sample -> null. */
export function nearestRank(xs: number[], p: number): number | null {
  if (!xs.length) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}

function summarize(s: Scenario, reps: ReplicationResult[]): SimulationResult['summary'] {
  const pooled = reps.flatMap((r) => r.cycleTimesMs);
  const roleNames = reps[0]?.roles.map((r) => r.role) ?? [];
  const roles: RoleStats[] = roleNames.map((role) => {
    const per = reps.map((r) => r.roles.find((x) => x.role === role)!);
    const waits = per.map((x) => x.meanWaitMs).filter((x): x is number => x !== null);
    const p95s = per.map((x) => x.p95WaitMs).filter((x): x is number => x !== null);
    return {
      role,
      capacity: s.capacities[role],
      tasks: per.reduce((a, x) => a + x.tasks, 0),
      meanWaitMs: mean(waits),
      p95WaitMs: mean(p95s),
      utilization: mean(per.map((x) => x.utilization)) ?? 0,
      peakQueue: Math.max(...per.map((x) => x.peakQueue)),
    };
  });
  const worst = [...roles].sort((a, b) => (b.meanWaitMs ?? 0) - (a.meanWaitMs ?? 0))[0];
  return {
    completed: reps.reduce((a, r) => a + r.completed, 0),
    unfinished: reps.reduce((a, r) => a + r.unfinished, 0),
    meanCycleMs: mean(pooled),
    p95CycleMs: nearestRank(pooled, 0.95),
    roles,
    bottleneck: worst && (worst.meanWaitMs ?? 0) > 0 ? worst.role : null,
  };
}

export interface Comparison {
  metric: string;
  left: number | null;
  right: number | null;
  meanDiff: number | null;
  medianDiff: number | null;
  minDiff: number | null;
  maxDiff: number | null;
}

/** Paired comparison by replication index: d_i = metric(B_i) - metric(A_i). */
export function compare(a: SimulationResult, b: SimulationResult): { paired: boolean; rows: Comparison[] } {
  if (a.semanticHash !== b.semanticHash) throw new ScenarioError('the two runs used different process versions');
  const n = Math.min(a.replications.length, b.replications.length);
  const paired = a.scenario.seed === b.scenario.seed;
  const metrics: [string, (r: ReplicationResult) => number | null][] = [
    ['mean cycle time (ms)', (r) => r.meanCycleMs],
    ['p95 cycle time (ms)', (r) => r.p95CycleMs],
    ['completed cases', (r) => r.completed],
    ['unfinished cases', (r) => r.unfinished],
  ];
  const roleNames = a.summary.roles.map((r) => r.role);
  for (const role of roleNames) {
    metrics.push([`${role} mean wait (ms)`, (r) => r.roles.find((x) => x.role === role)?.meanWaitMs ?? null]);
    metrics.push([`${role} utilization`, (r) => r.roles.find((x) => x.role === role)?.utilization ?? null]);
  }
  const rows = metrics.map(([metric, f]) => {
    const diffs: number[] = [];
    for (let i = 0; i < n; i++) {
      const x = f(a.replications[i]), y = f(b.replications[i]);
      if (x !== null && y !== null) diffs.push(y - x);
    }
    const sorted = [...diffs].sort((p, q) => p - q);
    return {
      metric,
      left: mean(a.replications.map(f).filter((x): x is number => x !== null)),
      right: mean(b.replications.map(f).filter((x): x is number => x !== null)),
      meanDiff: mean(diffs),
      medianDiff: sorted.length ? (sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2) : null,
      minDiff: sorted.length ? sorted[0] : null,
      maxDiff: sorted.length ? sorted[sorted.length - 1] : null,
    };
  });
  return { paired, rows };
}

/** Default procurement scenario: 100 synthetic requests over one week. */
export function procurementScenario(managerCapacity = 1, seed = 7): Scenario {
  const MIN = 60_000;
  return {
    name: `Manager capacity ${managerCapacity}`,
    seed,
    replications: 5,
    horizonMs: 7 * 24 * 60 * MIN,
    arrivals: { kind: 'interval', count: 100, gap: { kind: 'uniform', minMs: 20 * MIN, maxMs: 124 * MIN } },
    capacities: { requester: 10, manager: managerCapacity, finance: 1 },
    durations: {
      request: { kind: 'uniform', minMs: 5 * MIN, maxMs: 15 * MIN },
      managerApproval: { kind: 'triangular', minMs: 30 * MIN, modeMs: 60 * MIN, maxMs: 180 * MIN },
      financeApproval: { kind: 'triangular', minMs: 20 * MIN, modeMs: 45 * MIN, maxMs: 120 * MIN },
    },
    branchWeights: { e_to_manager: 0.7, e_to_finance: 0.3, e_approved: 0.8, e_rejected: 0.2 },
  };
}

/** A starting scenario for any compiled process: equal routing, one server per role. */
export function defaultScenarioFor(ir: CompiledIR, seed = 7): Scenario {
  const ids = new Set(Object.keys(ir.nodesById));
  if (['request', 'managerApproval', 'financeApproval'].every((id) => ids.has(id))
    && ['e_to_manager', 'e_to_finance', 'e_approved', 'e_rejected'].every((id) => id in ir.edgesById)) {
    return procurementScenario(1, seed);
  }
  const MIN = 60_000;
  const capacities: Record<string, number> = {};
  const durations: Record<string, Dist> = {};
  const branchWeights: Record<string, number> = {};
  for (const node of Object.values(ir.nodesById)) {
    if (node.kind === 'human') {
      capacities[humanConfig(node).role] = 1;
      durations[node.id] = { kind: 'triangular', minMs: 5 * MIN, modeMs: 15 * MIN, maxMs: 45 * MIN };
    }
    if (node.kind === 'xorSplit') {
      const outs = ir.outgoingById[node.id];
      outs.forEach((e, i) => { branchWeights[e] = i === outs.length - 1 ? 1 - (outs.length - 1) * Math.floor(1000 / outs.length) / 1000 : Math.floor(1000 / outs.length) / 1000; });
    }
  }
  return {
    name: 'Default scenario',
    seed,
    replications: 5,
    horizonMs: 5 * 24 * 60 * MIN,
    arrivals: { kind: 'interval', count: 50, gap: { kind: 'uniform', minMs: 30 * MIN, maxMs: 90 * MIN } },
    capacities,
    durations,
    branchWeights,
  };
}
