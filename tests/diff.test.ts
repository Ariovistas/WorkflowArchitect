import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyCommand, diffModels, parseExpr, procurementModel, type ProcessModel } from '../src/core/index.js';

const base = () => procurementModel();
const kinds = (a: ProcessModel, b: ProcessModel) => diffModels(a, b).changes.map((c) => c.kind);

test('identical models have no changes', () => {
  const d = diffModels(base(), base());
  assert.equal(d.semanticChanged, false);
  assert.equal(d.presentationChanged, false);
  assert.equal(d.changes.length, 0);
  assert.equal(d.before.semanticHash, d.after.semanticHash);
});

test('a label change is presentation only', () => {
  const b = base();
  b.nodes.find((n) => n.id === 'financeApproval')!.label = 'Finance sign-off';
  const d = diffModels(base(), b);
  assert.equal(d.semanticChanged, false);
  assert.equal(d.presentationChanged, true);
  assert.deepEqual(d.changes.map((c) => [c.area, c.kind, c.id]), [['presentation', 'label_changed', 'financeApproval']]);
});

test('moving a node is presentation only', () => {
  const b = base();
  const box = b.layout.find((x) => x.nodeId === 'request')!;
  box.x += 40;
  const d = diffModels(base(), b);
  assert.equal(d.semanticChanged, false);
  assert.ok(d.changes.some((c) => c.kind === 'node_moved' && c.id === 'request'));
});

test('a guard change is semantic and shows both conditions', () => {
  const b = base();
  const e = b.edges.find((x) => x.condition)!;
  e.condition = parseExpr('amount <= 7500');
  const d = diffModels(base(), b);
  assert.equal(d.semanticChanged, true);
  const c = d.changes.find((x) => x.kind === 'condition_changed')!;
  assert.equal(c.id, e.id);
  assert.ok(c.after?.includes('7500'));
  assert.notEqual(c.before, c.after);
});

test('a role change is semantic', () => {
  const b = base();
  const n = b.nodes.find((x) => x.id === 'managerApproval')!;
  (n.config as { role: string }).role = 'finance';
  assert.ok(kinds(base(), b).includes('role_changed'));
  assert.equal(diffModels(base(), b).semanticChanged, true);
});

test('rerouting an edge is reported as a reroute', () => {
  const b = applyCommand(base(), { type: 'retarget', id: 'e_review_done', to: 'decisionJoin' });
  assert.ok(kinds(base(), b).includes('edge_rerouted'));
});

test('added and removed variables are counted', () => {
  const b = base();
  b.variables.push({ name: 'costCentre', type: 'string', input: false } as never);
  const d = diffModels(base(), b);
  assert.ok(d.changes.some((c) => c.kind === 'variable_added' && c.id === 'costCentre'));
  const back = diffModels(b, base());
  assert.ok(back.changes.some((c) => c.kind === 'variable_removed' && c.id === 'costCentre'));
});

test('diffing against an empty model lists every part as added', () => {
  const empty: ProcessModel = { ...base(), nodes: [], edges: [], variables: [] };
  const d = diffModels(empty, base());
  assert.equal(d.counts.nodesAdded, base().nodes.length);
  assert.equal(d.counts.edgesAdded, base().edges.length);
  assert.equal(d.counts.nodesRemoved, 0);
});

test('counts add up to the change list', () => {
  const b = base();
  b.nodes.find((n) => n.id === 'request')!.label = 'Ask';
  b.edges.find((x) => x.condition)!.condition = parseExpr('amount <= 1');
  const d = diffModels(base(), b);
  assert.equal(d.counts.semantic + d.counts.presentation, d.changes.length);
});

test('changes come in a stable order', () => {
  const b = base();
  b.nodes.forEach((n) => { n.label += '!'; });
  const one = diffModels(base(), b).changes.map((c) => c.id);
  const two = diffModels(base(), structuredClone(b)).changes.map((c) => c.id);
  assert.deepEqual(one, two);
});
