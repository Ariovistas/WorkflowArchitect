import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TEMPLATES, compile, exprFromJson, importBpmn, toBpmnXml, semanticHash } from '../src/core/index.js';

const SAMPLES = join(process.cwd(), 'samples', 'bpmn');
const sample = (name: string) => readFileSync(join(SAMPLES, name), 'utf8');
const codes = (r: { diagnostics: { code: string }[] }) => r.diagnostics.map((d) => d.code);

for (const [name, make] of Object.entries(TEMPLATES)) {
  test(`round trip keeps the semantics of the ${name} template`, () => {
    const model = make();
    const r = importBpmn(toBpmnXml(model));
    assert.ok(r.ok, JSON.stringify(r.diagnostics));
    assert.equal(semanticHash(r.model!), semanticHash(model));
    assert.equal(r.diagnostics.filter((d) => d.severity === 'error').length, 0);
    assert.ok(compile(r.model!).ir, 'the imported model compiles');
  });
}

test('round trip keeps labels, lanes and layout', () => {
  const model = TEMPLATES.procurement();
  const back = importBpmn(toBpmnXml(model)).model!;
  assert.deepEqual(back.nodes.map((n) => n.label).sort(), model.nodes.map((n) => n.label).sort());
  assert.equal(back.layout.length, model.layout.length);
});

test('the committed sample exports still import cleanly', () => {
  for (const f of ['purchase-request.bpmn', 'invoice-approval.bpmn', 'employee-onboarding.bpmn', 'leave-request.bpmn']) {
    const r = importBpmn(sample(f));
    assert.ok(r.ok, `${f}: ${JSON.stringify(r.diagnostics)}`);
  }
});

test('plain condition text is refused unless mapping is turned on', () => {
  const r = importBpmn(sample('partner-expense-claim.bpmn'));
  assert.equal(r.ok, false);
  assert.ok(codes(r).includes('unmapped_condition'));
  assert.equal(r.model, null);
});

test('with mapping turned on the partner file imports with warnings to confirm', () => {
  const r = importBpmn(sample('partner-expense-claim.bpmn'), { mapConditionText: true });
  assert.ok(r.ok, JSON.stringify(r.diagnostics));
  assert.ok(codes(r).includes('condition_mapped'));
  assert.ok(codes(r).includes('pair_inferred'));
  assert.ok(codes(r).includes('auto_layout'));
  assert.ok(r.diagnostics.every((d) => d.severity === 'warning'));
  assert.ok(r.stats.inferredPairs >= 1);
  assert.ok(compile(r.model!).ir);
});

test('pair inference can be switched off', () => {
  const r = importBpmn(sample('partner-expense-claim.bpmn'), { mapConditionText: true, inferPairs: false });
  assert.equal(r.ok, false);
});

test('a file with a DOCTYPE is refused', () => {
  const r = importBpmn(sample('unsafe-entity.bpmn'));
  assert.equal(r.ok, false);
  assert.ok(codes(r)[0].startsWith('xml_'));
});

test('a file that is not BPMN is refused', () => {
  const r = importBpmn('<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body/></html>');
  assert.equal(r.ok, false);
  assert.ok(codes(r).includes('not_bpmn'));
});

test('unsupported elements are reported, not silently dropped', () => {
  const xml = toBpmnXml(TEMPLATES.leave()).replace('</bpmn:process>', '<bpmn:subProcess id="sub1"/></bpmn:process>');
  const r = importBpmn(xml);
  assert.equal(r.ok, false);
  assert.ok(codes(r).includes('unsupported_element'));
});

test('a flow pointing at a missing node is refused', () => {
  const xml = toBpmnXml(TEMPLATES.leave()).replace(/targetRef="([^"]+)"/, 'targetRef="ghost"');
  const r = importBpmn(xml);
  assert.equal(r.ok, false);
  assert.ok(codes(r).includes('dangling_flow'));
});

test('duplicate ids are refused', () => {
  const model = TEMPLATES.leave();
  const xml = toBpmnXml(model);
  const ids = [...xml.matchAll(/<bpmn:userTask id="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(ids.length >= 2);
  const r = importBpmn(xml.replace(`id="${ids[1]}"`, `id="${ids[0]}"`));
  assert.equal(r.ok, false);
  assert.ok(codes(r).includes('duplicate_id'));
});

test('exprFromJson rebuilds a valid guard and refuses bad shapes', () => {
  const e = exprFromJson({ k: 'bin', op: 'le', left: { k: 'var', name: 'amount' }, right: { k: 'lit', value: 5 } });
  assert.equal(e.k, 'bin');
  assert.throws(() => exprFromJson({ k: 'bin', op: 'pow', left: { k: 'lit', value: 1 }, right: { k: 'lit', value: 2 } }));
  assert.throws(() => exprFromJson({ k: 'call', name: 'eval' }));
  assert.throws(() => exprFromJson({ k: 'var', name: '__proto__' }));
  let deep: unknown = { k: 'lit', value: 1 };
  for (let i = 0; i < 60; i++) deep = { k: 'not', arg: deep };
  assert.throws(() => exprFromJson(deep));
});

test('oversized input is refused by the XML limits', () => {
  const huge = toBpmnXml(TEMPLATES.leave()).replace('</bpmn:definitions>', `<!-- ${'x'.repeat(3 * 1024 * 1024)} --></bpmn:definitions>`);
  const r = importBpmn(huge);
  assert.equal(r.ok, false);
});
