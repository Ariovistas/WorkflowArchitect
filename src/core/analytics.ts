// Observed process performance (plan C16, S04 "Metric definitions" / "Actual execution").
// These numbers come from real cases, so they include human delay; they are never mixed with
// simulated estimates. Unfinished cases are counted, never reported as fast completions.
import { cmp } from './model.js';
import type { Instance, InstanceEvent, InstanceStatus } from './runtime.js';
import { mean, nearestRank } from './simulation.js';

export interface HistogramBin {
  fromMs: number;
  toMs: number;
  count: number;
}

export interface Histogram {
  binWidthMs: number;
  bins: HistogramBin[];
  /** values above the last bin edge (only when maxBins forced a cap) */
  overflow: number;
}

const NICE_MINUTES = [1, 2, 5, 10, 15, 20, 30, 60, 120, 180, 240, 360, 480, 720, 1440, 2880, 4320, 10080];

/**
 * Fixed bin policy: bins start at 0 and use the smallest "nice" width (1 min .. 1 week) that
 * covers the largest value in at most maxBins bins. The same data always gives the same bins.
 */
export function histogram(valuesMs: readonly number[], maxBins = 12): Histogram {
  if (!valuesMs.length) return { binWidthMs: 0, bins: [], overflow: 0 };
  const max = Math.max(...valuesMs);
  const width = (NICE_MINUTES.find((m) => m * 60_000 * maxBins > max) ?? NICE_MINUTES[NICE_MINUTES.length - 1]) * 60_000;
  const n = Math.min(maxBins, Math.max(1, Math.floor(max / width) + 1));
  const bins: HistogramBin[] = Array.from({ length: n }, (_, i) => ({ fromMs: i * width, toMs: (i + 1) * width, count: 0 }));
  let overflow = 0;
  for (const v of valuesMs) {
    const i = Math.floor(Math.max(0, v) / width);
    if (i < n) bins[i].count++;
    else overflow++;
  }
  return { binWidthMs: width, bins, overflow };
}

export interface Distribution {
  count: number;
  meanMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
}

export function distribution(xs: readonly number[]): Distribution {
  return {
    count: xs.length,
    meanMs: mean([...xs]),
    p50Ms: nearestRank([...xs], 0.5),
    p95Ms: nearestRank([...xs], 0.95),
    maxMs: xs.length ? Math.max(...xs) : null,
  };
}

export interface NodeStats {
  nodeId: string;
  label: string;
  role: string;
  tasks: number;
  completed: number;
  open: number;
  wait: Distribution;
  service: Distribution;
  reassignments: number;
}

export interface ObservedReport {
  generatedAt: number;
  filter: { processId: string | null; version: number | null; fromMs: number | null; toMs: number | null };
  counts: Record<InstanceStatus, number> & { total: number };
  completeness: { complete: boolean; unfinished: number; note: string };
  cycle: Distribution;
  cycleHistogram: Histogram;
  pausedMs: { instances: number; totalMs: number };
  throughputPerDay: number | null;
  nodes: NodeStats[];
  roles: { role: string; open: number; completed: number; meanWaitMs: number | null }[];
  versions: { version: number; instances: number }[];
  blockedReasons: { code: string; count: number }[];
}

export interface ReportInput {
  instances: readonly Instance[];
  /** label and role per node id, from the pinned revisions */
  nodeInfo: (inst: Instance, nodeId: string) => { label: string; role: string };
  now: number;
  filter?: Partial<ObservedReport['filter']>;
}

/** Wait and service per task from the event history; a release or reassignment splits intervals. */
export function taskIntervals(events: readonly InstanceEvent[]): Map<string, { createdAt: number; firstClaim: number | null; serviceMs: number; completedAt: number | null; reassigned: number }> {
  const out = new Map<string, { createdAt: number; firstClaim: number | null; serviceMs: number; completedAt: number | null; reassigned: number; claimedSince: number | null }>();
  for (const e of events) {
    const id = e.detail?.task as string | undefined;
    if (!id) continue;
    if (e.kind === 'task_created') out.set(id, { createdAt: e.ts, firstClaim: null, serviceMs: 0, completedAt: null, reassigned: 0, claimedSince: null });
    const t = out.get(id);
    if (!t) continue;
    if (e.kind === 'task_claimed' || e.kind === 'task_reassigned') {
      if (t.claimedSince !== null) t.serviceMs += e.ts - t.claimedSince;
      if (t.firstClaim === null) t.firstClaim = e.ts;
      t.claimedSince = e.ts;
      if (e.kind === 'task_reassigned') t.reassigned++;
    } else if (e.kind === 'task_released') {
      if (t.claimedSince !== null) t.serviceMs += e.ts - t.claimedSince;
      t.claimedSince = null;
    } else if (e.kind === 'task_completed') {
      if (t.claimedSince !== null) t.serviceMs += e.ts - t.claimedSince;
      t.claimedSince = null;
      t.completedAt = e.ts;
    }
  }
  return new Map([...out].map(([k, v]) => [k, { createdAt: v.createdAt, firstClaim: v.firstClaim, serviceMs: v.serviceMs, completedAt: v.completedAt, reassigned: v.reassigned }]));
}

/** Paused wall-clock time from pause/resume pairs (an open pause counts up to the end or now). */
export function pausedDuration(inst: Instance, now: number): number {
  let total = 0;
  let since: number | null = null;
  for (const e of inst.events) {
    if (e.kind === 'instance_paused') since = e.ts;
    else if (e.kind === 'instance_resumed' && since !== null) { total += e.ts - since; since = null; }
  }
  if (since !== null) total += (inst.endedAt ?? now) - since;
  return total;
}

export function observedReport(input: ReportInput): ObservedReport {
  const f = { processId: null, version: null, fromMs: null, toMs: null, ...input.filter };
  const list = input.instances.filter((i) =>
    (f.processId === null || i.processId === f.processId)
    && (f.version === null || i.version === f.version)
    && (f.fromMs === null || i.startedAt >= f.fromMs)
    && (f.toMs === null || i.startedAt < f.toMs));
  const counts = { RUNNING: 0, PAUSED: 0, COMPLETED: 0, CANCELLED: 0, BLOCKED: 0, total: list.length } as ObservedReport['counts'];
  for (const i of list) counts[i.status]++;
  const cycles = list.filter((i) => i.status === 'COMPLETED' && i.endedAt !== null).map((i) => i.endedAt! - i.startedAt);
  const unfinished = counts.RUNNING + counts.PAUSED + counts.BLOCKED;

  const nodes = new Map<string, NodeStats & { waits: number[]; services: number[] }>();
  const roles = new Map<string, { open: number; completed: number; waits: number[] }>();
  let pausedInstances = 0, pausedTotal = 0;
  for (const inst of list) {
    const p = pausedDuration(inst, input.now);
    if (p > 0) { pausedInstances++; pausedTotal += p; }
    const intervals = taskIntervals(inst.events);
    for (const t of inst.tasks) {
      const key = `${inst.processId}:${t.nodeId}`;
      let n = nodes.get(key);
      if (!n) {
        const info = input.nodeInfo(inst, t.nodeId);
        n = { nodeId: t.nodeId, label: info.label, role: t.role, tasks: 0, completed: 0, open: 0, wait: distribution([]), service: distribution([]), reassignments: 0, waits: [], services: [] };
        nodes.set(key, n);
      }
      const r = roles.get(t.role) ?? { open: 0, completed: 0, waits: [] };
      roles.set(t.role, r);
      n.tasks++;
      const iv = intervals.get(t.id);
      if (t.status === 'completed') { n.completed++; r.completed++; }
      if (t.status === 'open' || t.status === 'claimed') { n.open++; r.open++; }
      if (iv) {
        n.reassignments += iv.reassigned;
        if (iv.firstClaim !== null) { n.waits.push(iv.firstClaim - iv.createdAt); r.waits.push(iv.firstClaim - iv.createdAt); }
        if (iv.completedAt !== null) n.services.push(iv.serviceMs);
      }
    }
  }
  const nodeStats = [...nodes.values()]
    .map(({ waits, services, ...n }) => ({ ...n, wait: distribution(waits), service: distribution(services) }))
    .sort((a, b) => cmp(a.nodeId, b.nodeId));
  const starts = list.map((i) => i.startedAt);
  const spanMs = starts.length ? Math.max(input.now, ...list.map((i) => i.endedAt ?? 0)) - Math.min(...starts) : 0;
  const versions = new Map<number, number>();
  for (const i of list) versions.set(i.version, (versions.get(i.version) ?? 0) + 1);
  const blocked = new Map<string, number>();
  for (const i of list) if (i.status === 'BLOCKED' && i.blocked) blocked.set(i.blocked.code, (blocked.get(i.blocked.code) ?? 0) + 1);
  return {
    generatedAt: input.now,
    filter: f,
    counts,
    completeness: {
      complete: unfinished === 0,
      unfinished,
      note: unfinished
        ? `${unfinished} case(s) are still open; their cycle time is not known yet and they are excluded from the cycle statistics, not counted as fast.`
        : 'Every case in this filter has finished.',
    },
    cycle: distribution(cycles),
    cycleHistogram: histogram(cycles),
    pausedMs: { instances: pausedInstances, totalMs: pausedTotal },
    throughputPerDay: spanMs > 0 ? (counts.COMPLETED / spanMs) * 86_400_000 : null,
    nodes: nodeStats,
    roles: [...roles.entries()].map(([role, r]) => ({ role, open: r.open, completed: r.completed, meanWaitMs: mean(r.waits) })).sort((a, b) => cmp(a.role, b.role)),
    versions: [...versions.entries()].map(([version, instances]) => ({ version, instances })).sort((a, b) => a.version - b.version),
    blockedReasons: [...blocked.entries()].map(([code, count]) => ({ code, count })).sort((a, b) => cmp(a.code, b.code)),
  };
}

// ---------------------------------------------------------------- safe CSV

/**
 * One CSV cell. Text that a spreadsheet would treat as a formula (= + - @, tab, carriage return)
 * is prefixed with an apostrophe; quotes are doubled; cells with separators are quoted.
 */
export function csvCell(v: string | number | boolean | null | undefined): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  let s = v;
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s) || s !== s.trim()) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function toCsv(header: string[], rows: (string | number | boolean | null | undefined)[][]): string {
  return [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
