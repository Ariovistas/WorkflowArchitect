// Pure graph editing commands with undo/redo, independent of any rendering (plan C04).
import { parseExpr } from './expr.js';
import { cloneModel, type Edge, type LayoutBox, type NodeKind, type ProcessModel, type ProcessNode } from './model.js';

export type GraphCommand =
  | { type: 'addNode'; kind: Exclude<NodeKind, 'start' | 'end' | 'xorJoin' | 'andJoin'>; x: number; y: number; label?: string }
  | { type: 'moveNode'; id: string; x: number; y: number }
  | { type: 'deleteNode'; id: string }
  | { type: 'connect'; from: string; to: string }
  | { type: 'deleteEdge'; id: string }
  | { type: 'retarget'; id: string; to: string }
  | { type: 'setLabel'; id: string; label: string }
  | { type: 'setRole'; id: string; role: string }
  | { type: 'setDelay'; id: string; durationMs: number }
  | { type: 'setGuard'; id: string; text: string; priority: number }
  | { type: 'setDefault'; id: string };

export class CommandError extends Error {}

function uniqueId(model: ProcessModel, base: string): string {
  const taken = new Set([...model.nodes.map((n) => n.id), ...model.edges.map((e) => e.id)]);
  for (let i = 1; ; i++) {
    const id = `${base}${i}`;
    if (!taken.has(id)) return id;
  }
}

function sizeFor(kind: NodeKind): { width: number; height: number } {
  if (kind === 'start' || kind === 'end') return { width: 44, height: 44 };
  if (kind.endsWith('Split') || kind.endsWith('Join')) return { width: 56, height: 56 };
  return { width: 132, height: 56 };
}

function node(model: ProcessModel, id: string): ProcessNode {
  const n = model.nodes.find((x) => x.id === id);
  if (!n) throw new CommandError(`no node '${id}'`);
  return n;
}

function edge(model: ProcessModel, id: string): Edge {
  const e = model.edges.find((x) => x.id === id);
  if (!e) throw new CommandError(`no edge '${id}'`);
  return e;
}

const finite = (n: number) => Math.round(Math.max(-100_000, Math.min(100_000, Number.isFinite(n) ? n : 0)));

/** Returns a new model; never mutates the input. */
export function applyCommand(input: ProcessModel, cmd: GraphCommand): ProcessModel {
  const m = cloneModel(input);
  switch (cmd.type) {
    case 'addNode': {
      const base = { human: 'task', assignment: 'assign', delay: 'wait', xorSplit: 'choice', andSplit: 'parallel' }[cmd.kind];
      const id = uniqueId(m, base);
      const defaults: Record<string, Partial<ProcessNode>> = {
        human: { config: { role: 'participant', form: { fields: [] } } },
        assignment: { config: { assign: [] } },
        delay: { config: { durationMs: 60_000 } },
      };
      m.nodes.push({ id, kind: cmd.kind, label: cmd.label ?? labelFor(cmd.kind), ...(defaults[cmd.kind] ?? {}) });
      m.layout.push({ nodeId: id, x: finite(cmd.x), y: finite(cmd.y), ...sizeFor(cmd.kind) });
      if (cmd.kind === 'xorSplit' || cmd.kind === 'andSplit') {
        const joinKind: NodeKind = cmd.kind === 'xorSplit' ? 'xorJoin' : 'andJoin';
        const joinId = uniqueId(m, cmd.kind === 'xorSplit' ? 'merge' : 'sync');
        m.nodes[m.nodes.length - 1].pairId = joinId;
        m.nodes.push({ id: joinId, kind: joinKind, label: cmd.kind === 'xorSplit' ? 'Merge' : 'Synchronize', pairId: id });
        m.layout.push({ nodeId: joinId, x: finite(cmd.x + 240), y: finite(cmd.y), ...sizeFor(joinKind) });
      }
      return m;
    }
    case 'moveNode': {
      const box = m.layout.find((l) => l.nodeId === cmd.id);
      if (!box) throw new CommandError(`no layout for '${cmd.id}'`);
      box.x = finite(cmd.x);
      box.y = finite(cmd.y);
      return m;
    }
    case 'deleteNode': {
      const n = node(m, cmd.id);
      if (n.kind === 'start' || n.kind === 'end') throw new CommandError('the start and end cannot be deleted');
      const gone = new Set([n.id]);
      if (n.pairId) gone.add(n.pairId);
      m.nodes = m.nodes.filter((x) => !gone.has(x.id));
      m.edges = m.edges.filter((e) => !gone.has(e.from) && !gone.has(e.to));
      m.layout = m.layout.filter((l) => !gone.has(l.nodeId));
      return m;
    }
    case 'connect': {
      node(m, cmd.from);
      node(m, cmd.to);
      if (cmd.from === cmd.to) throw new CommandError('a node cannot connect to itself');
      if (m.edges.some((e) => e.from === cmd.from && e.to === cmd.to)) throw new CommandError('these nodes are already connected');
      m.edges.push({ id: uniqueId(m, 'e'), from: cmd.from, to: cmd.to });
      return m;
    }
    case 'deleteEdge':
      edge(m, cmd.id);
      m.edges = m.edges.filter((e) => e.id !== cmd.id);
      return m;
    case 'retarget':
      node(m, cmd.to);
      edge(m, cmd.id).to = cmd.to;
      return m;
    case 'setLabel':
      node(m, cmd.id).label = cmd.label.slice(0, 200);
      return m;
    case 'setRole': {
      const n = node(m, cmd.id);
      if (n.kind !== 'human') throw new CommandError('only human tasks have a role');
      const cfg = (n.config ?? { role: '', form: { fields: [] } }) as { role: string; form: { fields: [] } };
      n.config = { ...cfg, role: cmd.role.trim().slice(0, 64) };
      return m;
    }
    case 'setDelay': {
      const n = node(m, cmd.id);
      if (n.kind !== 'delay') throw new CommandError('only delays have a duration');
      n.config = { durationMs: Math.max(1, Math.round(cmd.durationMs)) };
      return m;
    }
    case 'setGuard': {
      const e = edge(m, cmd.id);
      e.condition = parseExpr(cmd.text); // throws ExprSyntaxError with a position
      e.priority = Math.round(cmd.priority);
      delete e.isDefault;
      return m;
    }
    case 'setDefault': {
      const e = edge(m, cmd.id);
      for (const other of m.edges) if (other.from === e.from && other.isDefault) delete other.isDefault;
      e.isDefault = true;
      delete e.condition;
      delete e.priority;
      return m;
    }
  }
}

function labelFor(kind: NodeKind): string {
  return { human: 'New task', assignment: 'Set values', delay: 'Wait', xorSplit: 'Choose', andSplit: 'Split' }[kind as string] ?? kind;
}

/** Snapshot history: each entry is an immutable model. */
export class History {
  private past: ProcessModel[] = [];
  private future: ProcessModel[] = [];
  constructor(private current: ProcessModel, private readonly limit = 100) {}

  get model(): ProcessModel { return this.current; }
  get canUndo(): boolean { return this.past.length > 0; }
  get canRedo(): boolean { return this.future.length > 0; }

  apply(cmd: GraphCommand): ProcessModel {
    const next = applyCommand(this.current, cmd);
    this.past.push(this.current);
    if (this.past.length > this.limit) this.past.shift();
    this.future = [];
    this.current = next;
    return next;
  }

  undo(): ProcessModel {
    const prev = this.past.pop();
    if (prev) { this.future.push(this.current); this.current = prev; }
    return this.current;
  }

  redo(): ProcessModel {
    const next = this.future.pop();
    if (next) { this.past.push(this.current); this.current = next; }
    return this.current;
  }

  reset(model: ProcessModel): void {
    this.current = model;
    this.past = [];
    this.future = [];
  }
}

export type { LayoutBox };
