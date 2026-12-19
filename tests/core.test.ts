import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  CanonicalError, ExprSyntaxError, MAX_OPS, applyCommand, canonicalJson, checkValue, compile, digest, evaluate,
  formatExpr, parseExpr, procurementModel, sha256Hex, toBpmnXml, History, type Expr,
} from '../src/core/index.js';

test('sha256 matches node:crypto', () => {
  for (const s of ['', 'abc', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'h\u00e9llo \u{1F600}', 'x'.repeat(1000)]) {
    assert.equal(sha256Hex(s), createHash('sha256').update(s, 'utf8').digest('hex'), `input length ${s.length}`);
  }
});

test('canonical JSON sorts keys, normalizes strings and refuses unsafe numbers', () => {
  assert.equal(canonicalJson({ b: 1, a: [true, null, 'x'] }), '{"a":[true,null,"x"],"b":1}');
  assert.equal(canonicalJson({ s: 'e\u0301' }), canonicalJson({ s: '\u00e9' }));
  assert.equal(digest('t', { a: 1, b: 2 }), digest('t', { b: 2, a: 1 }));
  assert.notEqual(digest('t', { a: 1 }), digest('u', { a: 1 }));
  assert.throws(() => canonicalJson({ x: Number.NaN }), (e: unknown) => e instanceof CanonicalError && e.code === 'non_finite_number' && e.pointer === '/x');
  assert.throws(() => canonicalJson([1.5]), (e: unknown) => e instanceof CanonicalError && e.code === 'unsafe_number');
});

test('expressions parse, format and evaluate without eval', () => {
  const e = parseExpr('amount <= 5000 and not (approval == "rejected")');
  assert.equal(formatExpr(parseExpr(formatExpr(e))), formatExpr(e));
  assert.deepEqual(evaluate(e, { amount: 100, approval: 'approved' }), { ok: true, value: true });
  assert.deepEqual(evaluate(e, { amount: 9000, approval: 'approved' }), { ok: true, value: false });
  // short circuit: the right side would divide by zero
  assert.deepEqual(evaluate(parseExpr('false and 1 / 0 == 1'), {}), { ok: true, value: false });
  const div = evaluate(parseExpr('7 / 2'), {});
  assert.equal(div.ok, false);
  assert.equal(!div.ok && div.code, 'inexact_division');
  const big = evaluate(parseExpr('9007199254740991 + 1'), {});
  assert.equal(!big.ok && big.code, 'unsafe_integer');
  assert.throws(() => parseExpr('amount <='), ExprSyntaxError);
  assert.throws(() => parseExpr('process.exit()'), ExprSyntaxError);
});

test('expressions over the operation budget are refused', () => {
  let e: Expr = { k: 'lit', value: 1 };
  for (let i = 0; i < MAX_OPS + 5; i++) e = { k: 'bin', op: 'add', left: e, right: { k: 'lit', value: 1 } };
  const r = evaluate(e, {});
  assert.equal(r.ok, false);
});

test('typed values are checked against declarations', () => {
  assert.equal(checkValue({ name: 'n', type: 'integer', min: 1, max: 10 }, 5), null);
  assert.notEqual(checkValue({ name: 'n', type: 'integer', min: 1, max: 10 }, 11), null);
  assert.notEqual(checkValue({ name: 'n', type: 'integer' }, 1.5), null);
  assert.notEqual(checkValue({ name: 'e', type: 'enum', values: ['a', 'b'] }, 'c'), null);
});

const codes = (m: ReturnType<typeof procurementModel>) => compile(m).diagnostics.filter((d) => d.severity === 'error').map((d) => d.code);

test('the procurement model compiles cleanly and hashes stably', () => {
  const r = compile(procurementModel());
  assert.equal(r.ok, true, JSON.stringify(r.diagnostics));
  assert.ok(r.ir);
  assert.equal(r.ir.topologicalOrder[0], 'start');
  assert.equal(r.ir.topologicalOrder.at(-1), 'end');
  const moved = applyCommand(procurementModel(), { type: 'moveNode', id: 'request', x: 999, y: 999 });
  const r2 = compile(moved);
  assert.equal(r2.semanticHash, r.semanticHash, 'moving a node does not change meaning');
  assert.notEqual(r2.presentationHash, r.presentationHash);
});

test('compiler rejects structural mistakes with located diagnostics', () => {
  const cross = applyCommand(procurementModel(), { type: 'retarget', id: 'e_review_done', to: 'decisionJoin' });
  const r = compile(cross);
  assert.equal(r.ok, false);
  assert.ok(r.diagnostics.some((d) => d.code === 'cross_branch_edge' && d.edgeId === 'e_review_done'));
  for (const d of r.diagnostics) assert.ok(d.remediation.length > 0);

  const loop = procurementModel();
  loop.edges.push({ id: 'e_back', from: 'recordApproval', to: 'request' });
  assert.ok(codes(loop).includes('cycle') || codes(loop).includes('degree'));

  const noDefault = procurementModel();
  noDefault.edges.find((e) => e.id === 'e_to_finance')!.isDefault = false;
  assert.ok(codes(noDefault).some((c) => c === 'default_count' || c === 'missing_guard'));

  const v2 = procurementModel() as unknown as { schemaVersion: number };
  v2.schemaVersion = 2;
  assert.ok(codes(v2 as never).includes('unsupported_version'));
});

test('dataflow finds unassigned reads and parallel write conflicts', () => {
  const m = procurementModel();
  // read approvedAmount at the decision, before anything writes it
  m.edges.find((e) => e.id === 'e_approved')!.condition = parseExpr('approvedAmount > 0');
  assert.ok(codes(m).includes('possibly_unassigned'));

  const w = procurementModel();
  const review = w.nodes.find((n) => n.id === 'reserveReview')!;
  (review.config as { assign: { target: string; expr: Expr }[] }).assign.push({ target: 'recordDone', expr: { k: 'lit', value: false } });
  assert.ok(codes(w).includes('parallel_write_conflict'));
});

test('graph commands keep pairs together and undo/redo exactly', () => {
  const h = new History(procurementModel());
  const before = JSON.stringify(h.model);
  h.apply({ type: 'addNode', kind: 'andSplit', x: 10, y: 10 });
  const added = h.model.nodes.filter((n) => !procurementModel().nodes.some((o) => o.id === n.id));
  assert.equal(added.length, 2, 'a split comes with its join');
  assert.equal(added[0].pairId, added[1].id);
  h.apply({ type: 'deleteNode', id: added[0].id });
  assert.equal(h.model.nodes.length, procurementModel().nodes.length);
  h.undo(); h.undo();
  assert.equal(JSON.stringify(h.model), before);
  h.redo();
  assert.equal(h.model.nodes.length, procurementModel().nodes.length + 2);
  assert.throws(() => h.apply({ type: 'setGuard', id: 'e_to_manager', text: 'amount <=', priority: 1 }), ExprSyntaxError);
});

test('BPMN export escapes text and carries the extension namespace', () => {
  const m = procurementModel();
  m.nodes.find((n) => n.id === 'request')!.label = 'Req <&> "quote"';
  const xml = toBpmnXml(m);
  assert.ok(xml.includes('Req &lt;&amp;&gt; &quot;quote&quot;'));
  assert.ok(!xml.includes('Req <&>'));
  assert.ok(xml.includes('urn:ariovistas:workflowarchitect:bpmn-extension:1'));
  assert.ok(xml.includes('<bpmn:exclusiveGateway') && xml.includes('<bpmn:parallelGateway'));
});
