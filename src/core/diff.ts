// Review diff (plan C09, S05 "Review and diff"): what changed between two revisions, split into
// semantic changes (behaviour the engine runs) and presentation changes (labels, lanes, layout).
// Reviewers approve the semantic digest, so a moved box must never look like a behaviour change.
import { canonicalJson } from './canonical.js';
import { formatExpr } from './expr.js';
import { cmp, humanConfig, presentationHash, semanticHash, type Edge, type ProcessModel, type ProcessNode } from './model.js';

export type ChangeArea = 'semantic' | 'presentation';

export interface Change {
  area: ChangeArea;
  kind:
    | 'variable_added' | 'variable_removed' | 'variable_changed'
    | 'node_added' | 'node_removed' | 'node_kind_changed' | 'role_changed' | 'form_changed' | 'config_changed' | 'pair_changed'
    | 'edge_added' | 'edge_removed' | 'edge_rerouted' | 'condition_changed' | 'routing_changed'
    | 'label_changed' | 'lane_changed' | 'node_moved' | 'title_changed' | 'lanes_changed';
  id: string;
  message: string;
  before?: string;
  after?: string;
}

export interface ModelDiff {
  semanticChanged: boolean;
  presentationChanged: boolean;
  before: { semanticHash: string; presentationHash: string };
  after: { semanticHash: string; presentationHash: string };
  changes: Change[];
  counts: { semantic: number; presentation: number; nodesAdded: number; nodesRemoved: number; edgesAdded: number; edgesRemoved: number };
}

const cond = (e: Edge) => (e.isDefault ? 'default' : e.condition ? formatExpr(e.condition) : 'always');

function describeNode(n: ProcessNode): string {
  return `${n.kind} "${n.label}"`;
}

export function diffModels(before: ProcessModel, after: ProcessModel): ModelDiff {
  const changes: Change[] = [];
  const add = (c: Change) => changes.push(c);

  if (before.title !== after.title) add({ area: 'presentation', kind: 'title_changed', id: after.id, message: 'Title changed', before: before.title, after: after.title });

  // variables
  const bv = new Map(before.variables.map((v) => [v.name, v]));
  const av = new Map(after.variables.map((v) => [v.name, v]));
  for (const [name, v] of av) {
    const old = bv.get(name);
    if (!old) add({ area: 'semantic', kind: 'variable_added', id: name, message: `Variable "${name}" (${v.type}) added` });
    else if (canonicalJson(old) !== canonicalJson(v)) add({ area: 'semantic', kind: 'variable_changed', id: name, message: `Variable "${name}" changed`, before: canonicalJson(old), after: canonicalJson(v) });
  }
  for (const [name, v] of bv) if (!av.has(name)) add({ area: 'semantic', kind: 'variable_removed', id: name, message: `Variable "${name}" (${v.type}) removed` });

  // nodes
  const bn = new Map(before.nodes.map((n) => [n.id, n]));
  const an = new Map(after.nodes.map((n) => [n.id, n]));
  let nodesAdded = 0, nodesRemoved = 0;
  for (const [id, n] of an) {
    const old = bn.get(id);
    if (!old) { nodesAdded++; add({ area: 'semantic', kind: 'node_added', id, message: `Added ${describeNode(n)}` }); continue; }
    if (old.kind !== n.kind) add({ area: 'semantic', kind: 'node_kind_changed', id, message: `"${n.label}" changed kind`, before: old.kind, after: n.kind });
    else if (n.kind === 'human') {
      const ob = humanConfig(old), nb = humanConfig(n);
      if (ob.role !== nb.role) add({ area: 'semantic', kind: 'role_changed', id, message: `"${n.label}" is now done by a different role`, before: ob.role, after: nb.role });
      if (canonicalJson(ob.form) !== canonicalJson(nb.form)) {
        add({ area: 'semantic', kind: 'form_changed', id, message: `Form on "${n.label}" changed`, before: ob.form.fields.map((f) => f.variable + (f.required ? '*' : '')).join(', '), after: nb.form.fields.map((f) => f.variable + (f.required ? '*' : '')).join(', ') });
      }
    } else if (canonicalJson(old.config ?? {}) !== canonicalJson(n.config ?? {})) {
      add({ area: 'semantic', kind: 'config_changed', id, message: `Settings of "${n.label}" changed`, before: summarizeConfig(old), after: summarizeConfig(n) });
    }
    if ((old.pairId ?? null) !== (n.pairId ?? null)) add({ area: 'semantic', kind: 'pair_changed', id, message: `"${n.label}" is paired with a different gateway`, before: old.pairId ?? 'none', after: n.pairId ?? 'none' });
    if (old.label !== n.label) add({ area: 'presentation', kind: 'label_changed', id, message: 'Label changed', before: old.label, after: n.label });
    if ((old.laneId ?? null) !== (n.laneId ?? null)) add({ area: 'presentation', kind: 'lane_changed', id, message: `"${n.label}" moved to another lane`, before: old.laneId ?? 'none', after: n.laneId ?? 'none' });
  }
  for (const [id, n] of bn) if (!an.has(id)) { nodesRemoved++; add({ area: 'semantic', kind: 'node_removed', id, message: `Removed ${describeNode(n)}` }); }

  // edges
  const be = new Map(before.edges.map((e) => [e.id, e]));
  const ae = new Map(after.edges.map((e) => [e.id, e]));
  let edgesAdded = 0, edgesRemoved = 0;
  const name = (m: Map<string, ProcessNode>, id: string) => m.get(id)?.label ?? id;
  for (const [id, e] of ae) {
    const old = be.get(id);
    if (!old) { edgesAdded++; add({ area: 'semantic', kind: 'edge_added', id, message: `New flow "${name(an, e.from)}" -> "${name(an, e.to)}" (${cond(e)})` }); continue; }
    if (old.from !== e.from || old.to !== e.to) {
      add({ area: 'semantic', kind: 'edge_rerouted', id, message: `Flow ${id} now connects different steps`, before: `${name(bn, old.from)} -> ${name(bn, old.to)}`, after: `${name(an, e.from)} -> ${name(an, e.to)}` });
    }
    if (cond(old) !== cond(e)) add({ area: 'semantic', kind: 'condition_changed', id, message: `Condition on flow ${id} changed`, before: cond(old), after: cond(e) });
    else if ((old.priority ?? null) !== (e.priority ?? null)) add({ area: 'semantic', kind: 'routing_changed', id, message: `Evaluation order of flow ${id} changed`, before: String(old.priority ?? '-'), after: String(e.priority ?? '-') });
  }
  for (const [id, e] of be) if (!ae.has(id)) { edgesRemoved++; add({ area: 'semantic', kind: 'edge_removed', id, message: `Removed flow "${name(bn, e.from)}" -> "${name(bn, e.to)}"` }); }

  // presentation: lanes and layout
  if (canonicalJson([...before.lanes].sort((a, b) => cmp(a.id, b.id))) !== canonicalJson([...after.lanes].sort((a, b) => cmp(a.id, b.id)))) {
    add({ area: 'presentation', kind: 'lanes_changed', id: 'lanes', message: 'Lanes changed', before: before.lanes.map((l) => l.name).join(', '), after: after.lanes.map((l) => l.name).join(', ') });
  }
  const bl = new Map(before.layout.map((l) => [l.nodeId, l]));
  for (const l of after.layout) {
    const old = bl.get(l.nodeId);
    if (old && an.has(l.nodeId) && bn.has(l.nodeId) && (old.x !== l.x || old.y !== l.y || old.width !== l.width || old.height !== l.height)) {
      add({ area: 'presentation', kind: 'node_moved', id: l.nodeId, message: `"${name(an, l.nodeId)}" moved`, before: `${old.x},${old.y}`, after: `${l.x},${l.y}` });
    }
  }

  changes.sort((a, b) => (a.area === b.area ? 0 : a.area === 'semantic' ? -1 : 1));
  const bS = semanticHash(before), aS = semanticHash(after), bP = presentationHash(before), aP = presentationHash(after);
  return {
    semanticChanged: bS !== aS,
    presentationChanged: bP !== aP,
    before: { semanticHash: bS, presentationHash: bP },
    after: { semanticHash: aS, presentationHash: aP },
    changes,
    counts: {
      semantic: changes.filter((c) => c.area === 'semantic').length,
      presentation: changes.filter((c) => c.area === 'presentation').length,
      nodesAdded, nodesRemoved, edgesAdded, edgesRemoved,
    },
  };
}

function summarizeConfig(n: ProcessNode): string {
  if (n.kind === 'delay') return `${(n.config as { durationMs?: number })?.durationMs ?? 0} ms`;
  if (n.kind === 'assignment') return ((n.config as { assign?: { target: string; expr: Parameters<typeof formatExpr>[0] }[] })?.assign ?? []).map((a) => `${a.target} = ${formatExpr(a.expr)}`).join('; ');
  return canonicalJson(n.config ?? {});
}
