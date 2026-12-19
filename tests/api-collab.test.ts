// Projects, members, reviews and publishing through the HTTP API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PR1, boot, publish, type Booted } from './helpers.js';

async function withApp(fn: (b: Booted) => Promise<void>) {
  const b = await boot();
  try { await fn(b); } finally { await b.app.close(); }
}

test('health, liveness and readiness answer without signing in', () => withApp(async (b) => {
  for (const path of ['/health', '/health/live', '/health/ready']) assert.equal((await b.raw(path)).status, 200, path);
  const ready = await (await b.raw('/health/ready')).json() as { schema: number; persistent: boolean };
  assert.equal(ready.schema, 2);
  assert.equal(ready.persistent, false);
}));

test('every response carries security headers and a request id', () => withApp(async (b) => {
  const res = await b.raw('/health');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.match(res.headers.get('x-request-id') ?? '', /^[0-9a-f-]{36}$/);
}));

test('unknown routes and wrong methods get JSON errors', () => withApp(async (b) => {
  const [s1, e1] = await b.call('ana', 'GET', '/nope');
  assert.equal(s1, 404);
  assert.equal(e1.code, 'not_found');
  const [s2, e2] = await b.call('ana', 'DELETE', '/projects');
  assert.equal(s2, 405);
  assert.equal(e2.code, 'method_not_allowed');
}));

test('a body that is not JSON is refused', () => withApp(async (b) => {
  const res = await b.raw('/projects', { method: 'POST', headers: { 'X-Demo-User': 'ana', 'Content-Type': 'application/json' }, body: '{not json' });
  assert.equal(res.status, 400);
}));

test('people only see projects they belong to', () => withApp(async (b) => {
  const [, ana] = await b.call('ana', 'GET', '/projects');
  const [, pat] = await b.call('pat', 'GET', '/projects');
  const [, ivo] = await b.call('ivo', 'GET', '/projects');
  assert.deepEqual(ana.map((p: { id: string }) => p.id).sort(), ['p1', 'p2']);
  assert.ok(pat.some((p: { id: string }) => p.id === 'p1'));
  assert.deepEqual(ivo.map((p: { id: string }) => p.id), ['p2']);
  const [s] = await b.call('ivo', 'GET', '/projects/p1/processes');
  assert.equal(s, 404, 'a project you do not belong to looks like it does not exist');
}));

test('creating a project makes the creator its admin', () => withApp(async (b) => {
  const p = await b.ok('pat', 'POST', '/projects', { name: 'Pat side project' });
  const [, members] = await b.call('pat', 'GET', `/projects/${p.id}/members`);
  assert.deepEqual(members.map((m: { userId: string; role: string }) => [m.userId, m.role]), [['pat', 'admin']]);
}));

test('admins add, change and remove members; others cannot', () => withApp(async (b) => {
  const [denied] = await b.call('rui', 'PUT', '/projects/p1/members/ivo', { role: 'observer' });
  assert.equal(denied, 403);
  const added = await b.ok('ana', 'PUT', '/projects/p1/members/ivo', { role: 'observer' });
  assert.equal(added.rev, 1);
  const changed = await b.ok('ana', 'PUT', '/projects/p1/members/ivo', { role: 'participant', rev: 1 });
  assert.equal(changed.rev, 2);
  const [stale, body] = await b.call('ana', 'PUT', '/projects/p1/members/ivo', { role: 'designer', rev: 1 });
  assert.equal(stale, 409);
  assert.equal(body.code, 'stale_member');
  await b.ok('ana', 'DELETE', '/projects/p1/members/ivo');
  assert.equal((await b.call('ivo', 'GET', '/projects/p1/processes'))[0], 404);
}));

test('the last admin cannot be demoted or removed', () => withApp(async (b) => {
  const [s1, e1] = await b.call('ana', 'PUT', '/projects/p1/members/ana', { role: 'designer' });
  assert.equal(s1, 409);
  assert.equal(e1.code, 'last_admin');
  const [s2] = await b.call('ana', 'DELETE', '/projects/p1/members/ana');
  assert.equal(s2, 409);
  await b.ok('ana', 'PUT', '/projects/p1/members/rui', { role: 'admin' });
  await b.ok('ana', 'PUT', '/projects/p1/members/ana', { role: 'designer' });
}));

test('an unknown role or user is refused', () => withApp(async (b) => {
  assert.equal((await b.call('ana', 'PUT', '/projects/p1/members/ivo', { role: 'owner' }))[0], 400);
  assert.equal((await b.call('ana', 'PUT', '/projects/p1/members/nobody', { role: 'observer' }))[0], 404);
}));

test('an archived project is read-only until restored', () => withApp(async (b) => {
  await b.ok('ana', 'POST', '/projects/p1/archive');
  const [s, e] = await b.call('ana', 'POST', '/projects/p1/processes', { name: 'Blocked' });
  assert.equal(s, 409);
  assert.equal(e.code, 'archived');
  assert.equal((await b.call('ana', 'GET', '/projects/p1/processes'))[0], 200);
  assert.equal((await b.call('ana', 'POST', '/projects/p1/archive'))[0], 409);
  await b.ok('ana', 'POST', '/projects/p1/restore');
  await b.ok('ana', 'POST', '/projects/p1/processes', { name: 'Allowed again' });
}));

test('only admins archive projects', () => withApp(async (b) => {
  assert.equal((await b.call('rui', 'POST', '/projects/p1/archive'))[0], 403);
}));

test('processes can be created blank or from a template', () => withApp(async (b) => {
  const [, templates] = await b.call('ana', 'GET', '/projects/p1/templates');
  assert.deepEqual(templates.map((t: { id: string }) => t.id).sort(), ['invoice', 'leave', 'onboarding', 'procurement']);
  const blank = await b.ok('ana', 'POST', '/projects/p1/processes', { name: 'Blank one' });
  const fromT = await b.ok('ana', 'POST', '/projects/p1/processes', { name: 'Leave copy', template: 'leave' });
  const d1 = await b.ok('ana', 'GET', `/projects/p1/processes/${blank.id}/draft`);
  const d2 = await b.ok('ana', 'GET', `/projects/p1/processes/${fromT.id}/draft`);
  assert.ok(d1.model.nodes.length < d2.model.nodes.length);
  assert.equal(d2.model.id, fromT.id);
  assert.equal((await b.call('ana', 'POST', '/projects/p1/processes', { name: 'x', template: 'nope' }))[0], 400);
}));

test('participants and observers cannot design', () => withApp(async (b) => {
  assert.equal((await b.call('pat', 'POST', '/projects/p1/processes', { name: 'No' }))[0], 403);
  assert.equal((await b.call('obs', 'POST', '/projects/p1/processes', { name: 'No' }))[0], 403);
}));

test('saving a draft needs If-Match and returns an ETag', () => withApp(async (b) => {
  const [, draft, h] = await b.call('ana', 'GET', `${PR1}/draft`);
  assert.equal(h.get('etag'), `"${draft.rev}"`);
  const [s] = await b.call('ana', 'PUT', `${PR1}/draft`, { model: draft.model });
  assert.equal(s, 428);
  const saved = await b.ok('ana', 'PUT', `${PR1}/draft`, { model: draft.model }, { 'If-Match': `"${draft.rev}"` });
  assert.equal(saved.rev, draft.rev + 1);
}));

test('a reviewer cannot review their own revision', () => withApp(async (b) => {
  const [, draft] = await b.call('rui', 'GET', `${PR1}/draft`);
  await b.ok('ana', 'PUT', '/projects/p1/members/rui', { role: 'admin' });
  await b.ok('rui', 'PUT', `${PR1}/draft`, { model: draft.model }, { 'If-Match': `"${draft.rev}"` });
  const [, v] = await b.call('rui', 'POST', `${PR1}/validate`);
  const [s, e] = await b.call('rui', 'POST', `${PR1}/reviews`, { draftRev: v.draftRev, semanticHash: v.semanticHash, decision: 'approved' });
  assert.equal(s, 403);
  assert.equal(e.code, 'self_review');
}));

test('a review is tied to one revision and one digest', () => withApp(async (b) => {
  const [, v] = await b.call('ana', 'POST', `${PR1}/validate`);
  assert.equal((await b.call('rui', 'POST', `${PR1}/reviews`, { draftRev: v.draftRev - 1, semanticHash: v.semanticHash, decision: 'approved' }))[1].code, 'stale_draft');
  assert.equal((await b.call('rui', 'POST', `${PR1}/reviews`, { draftRev: v.draftRev, semanticHash: 'sha256:0', decision: 'approved' }))[1].code, 'digest_mismatch');
  assert.equal((await b.call('rui', 'POST', `${PR1}/reviews`, { draftRev: v.draftRev, semanticHash: v.semanticHash, decision: 'maybe' }))[0], 400);
}));

test('requesting changes needs a comment and blocks publishing that revision', () => withApp(async (b) => {
  const [, v] = await b.call('ana', 'POST', `${PR1}/validate`);
  assert.equal((await b.call('rui', 'POST', `${PR1}/reviews`, { draftRev: v.draftRev, semanticHash: v.semanticHash, decision: 'changes_requested' }))[0], 400);
  await b.ok('rui', 'POST', `${PR1}/reviews`, { draftRev: v.draftRev, semanticHash: v.semanticHash, decision: 'changes_requested', comment: 'Rename the finance step.' });
  const review = await b.ok('rui', 'GET', `${PR1}/review`);
  assert.equal(review.canPublish, false);
  assert.ok(review.blockers.some((x: string) => x.includes('Rename the finance step')));
  const [s, e] = await b.call('rui', 'POST', `${PR1}/publish`, { draftRev: v.draftRev, semanticHash: v.semanticHash });
  assert.equal(s, 409);
  assert.equal(e.code, 'changes_requested');
}));

test('the review screen lists blockers for the author and for roles that cannot publish', () => withApp(async (b) => {
  const own = await b.ok('ana', 'GET', `${PR1}/review`);
  assert.ok(own.blockers.some((x: string) => x.includes('someone else')));
  const obs = await b.ok('obs', 'GET', `${PR1}/review`);
  assert.ok(obs.blockers.some((x: string) => x.includes('cannot publish')));
  const rui = await b.ok('rui', 'GET', `${PR1}/review`);
  assert.equal(rui.canPublish, true);
  assert.equal(rui.against, null);
}));

test('publishing records an approval and refuses a layout-only republish', () => withApp(async (b) => {
  const r = await publish(b);
  assert.equal(r.version, 1);
  const review = await b.ok('rui', 'GET', `${PR1}/review`);
  assert.ok(review.reviews.some((x: { decision: string; reviewer: string }) => x.decision === 'approved' && x.reviewer === 'rui'));
  const [, draft] = await b.call('ana', 'GET', `${PR1}/draft`);
  draft.model.nodes[1].label = 'Only the words changed';
  const saved = await b.ok('ana', 'PUT', `${PR1}/draft`, { model: draft.model }, { 'If-Match': `"${draft.rev}"` });
  const [, v] = await b.call('ana', 'POST', `${PR1}/validate`);
  assert.equal(v.draftRev, saved.rev);
  const [s, e] = await b.call('rui', 'POST', `${PR1}/publish`, { draftRev: v.draftRev, semanticHash: v.semanticHash });
  assert.equal(s, 409);
  assert.equal(e.code, 'no_semantic_change');
}));

test('diff compares a published version with the draft', () => withApp(async (b) => {
  await publish(b);
  const [, draft] = await b.call('ana', 'GET', `${PR1}/draft`);
  const edge = draft.model.edges.find((x: { condition?: unknown }) => x.condition);
  edge.condition = { k: 'bin', op: 'le', left: { k: 'var', name: 'amount' }, right: { k: 'lit', value: 7500 } };
  await b.ok('ana', 'PUT', `${PR1}/draft`, { model: draft.model }, { 'If-Match': `"${draft.rev}"` });
  const d = await b.ok('rui', 'GET', `${PR1}/diff?from=1&to=draft`);
  assert.equal(d.semanticChanged, true);
  assert.ok(d.changes.some((c: { kind: string }) => c.kind === 'condition_changed'));
  const v = await b.ok('rui', 'GET', `${PR1}/versions`);
  assert.equal(v.length, 1);
  assert.equal(v[0].publishedBy, 'rui');
}));

test('export gives BPMN as a download with a file name', () => withApp(async (b) => {
  await publish(b);
  const res = await b.raw(`/projects/p1/processes/pr1/export?format=bpmn&version=1`, { headers: { 'X-Demo-User': 'obs' } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /xml/);
  assert.match(res.headers.get('content-disposition') ?? '', /pr1-v1\.bpmn/);
  assert.match(await res.text(), /<bpmn:definitions/);
  assert.equal((await b.call('obs', 'GET', `${PR1}/export?format=bpmn&version=9`))[0], 404);
}));
