// The command-line tool, run as a separate process the way an operator would.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = join(process.cwd(), 'dist', 'src', 'cli', 'main.js');
const run = (args: string[], input?: string, env: Record<string, string> = {}) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', input, env: { ...process.env, WA_LOG: '0', ...env }, timeout: 60_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const tmp = () => mkdtempSync(join(tmpdir(), 'wa-cli-'));
const MODELS = join(process.cwd(), 'samples', 'models');
const BPMN = join(process.cwd(), 'samples', 'bpmn');

test('--version prints the version', () => {
  const r = run(['--version']);
  assert.equal(r.code, 0);
  assert.match(r.out, /1\.0\.0/);
});

test('an unknown command is a usage error', () => {
  assert.equal(run(['frobnicate']).code, 4);
});

test('validate accepts a good model and rejects a broken one with exit 2', () => {
  assert.equal(run(['validate', join(MODELS, 'purchase-request.json')]).code, 0);
  const dir = tmp();
  const m = JSON.parse(readFileSync(join(MODELS, 'purchase-request.json'), 'utf8'));
  m.edges = m.edges.filter((e: { id: string }) => e.id !== 'e_start');
  writeFileSync(join(dir, 'broken.json'), JSON.stringify(m));
  const r = run(['validate', join(dir, 'broken.json')]);
  assert.equal(r.code, 2);
  assert.match(r.out + r.err, /error/i);
});

test('simulate prints a summary for a model and a saved scenario', () => {
  const r = run(['simulate', join(MODELS, 'purchase-request.json'), join(process.cwd(), 'samples', 'scenarios', 'manager-capacity-2.json')]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /cycle/i);
});

test('export-bpmn writes BPMN that import-bpmn reads back', () => {
  const dir = tmp();
  const x = run(['export-bpmn', join(MODELS, 'leave-request.json')]);
  assert.equal(x.code, 0);
  writeFileSync(join(dir, 'leave.bpmn'), x.out);
  const r = run(['import-bpmn', join(dir, 'leave.bpmn'), '--out', join(dir, 'leave.json')]);
  assert.equal(r.code, 0, r.err);
  assert.ok(existsSync(join(dir, 'leave.json')));
});

test('import-bpmn refuses plain condition text unless asked to map it', () => {
  assert.equal(run(['import-bpmn', join(BPMN, 'partner-expense-claim.bpmn')]).code, 2);
  assert.equal(run(['import-bpmn', join(BPMN, 'partner-expense-claim.bpmn'), '--map-conditions']).code, 0);
  assert.equal(run(['import-bpmn', join(BPMN, 'unsafe-entity.bpmn')]).code, 2);
});

test('seed-history, verify, backup, verify-backup and restore work together', () => {
  const root = tmp();
  const data = join(root, 'data');
  const seed = run(['seed-history', '--data', data, '--days', '3'], undefined, { WA_DEMO_PASSWORD: 'cli-test-password' });
  assert.equal(seed.code, 0, seed.err);
  assert.equal(run(['seed-history', '--data', data]).code, 4, 'refuses to overwrite an existing folder');
  assert.equal(run(['verify', '--data', data]).code, 0);
  const file = join(root, 'backup.json');
  assert.equal(run(['backup', '--data', data, '--out', file]).code, 0);
  assert.equal(run(['verify-backup', file]).code, 0);
  const other = join(root, 'other');
  const r = run(['restore', file, '--data', other]);
  assert.equal(r.code, 0, r.err);
  assert.equal(run(['verify', '--data', other]).code, 0);
  assert.notEqual(run(['restore', file, '--data', other]).code, 0, 'needs --force over existing data');
  assert.equal(run(['restore', file, '--data', other, '--force']).code, 0);
});

test('verify and verify-backup exit 3 on tampered data', () => {
  const root = tmp();
  const data = join(root, 'data');
  run(['seed-history', '--data', data, '--days', '2'], undefined, { WA_DEMO_PASSWORD: 'cli-test-password' });
  const file = join(root, 'backup.json');
  run(['backup', '--data', data, '--out', file]);
  const bk = JSON.parse(readFileSync(file, 'utf8'));
  bk.state.instances[0].events[0].actor = 'mallory';
  writeFileSync(file, JSON.stringify(bk));
  assert.equal(run(['verify-backup', file]).code, 3);
  const state = JSON.parse(readFileSync(join(data, 'workflowarchitect.json'), 'utf8'));
  state.instances[0].events[0].actor = 'mallory';
  writeFileSync(join(data, 'workflowarchitect.json'), JSON.stringify(state));
  assert.equal(run(['verify', '--data', data]).code, 3);
});

test('set-password reads from stdin, enforces a minimum length and signs the user out', () => {
  const data = join(tmp(), 'data');
  run(['seed-history', '--data', data, '--days', '1'], undefined, { WA_DEMO_PASSWORD: 'cli-test-password' });
  assert.equal(run(['set-password', 'ana', '--data', data], 'short\n').code, 2);
  assert.equal(run(['set-password', 'ghost', '--data', data], 'a-long-enough-password\n').code, 2);
  const ok = run(['set-password', 'ana', '--data', data], 'a-long-enough-password\n');
  assert.equal(ok.code, 0, ok.err);
  const state = JSON.parse(readFileSync(join(data, 'workflowarchitect.json'), 'utf8'));
  assert.ok(!JSON.stringify(state).includes('a-long-enough-password'));
  assert.equal(state.sessions.filter((s: { userId: string }) => s.userId === 'ana').length, 0);
});

test('serve refuses header identity on a non-loopback address', () => {
  const r = run(['serve', '--host', '0.0.0.0', '--dev-header-auth', '--port', '0']);
  assert.equal(r.code, 4);
  assert.match(r.err, /loopback|127\.0\.0\.1/i);
});

test('serve refuses to seed a public server with the default demo password', () => {
  const r = run(['serve', '--host', '0.0.0.0', '--port', '0', '--data', join(tmp(), 'new')]);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /WA_DEMO_PASSWORD/);
});

test('the demo runs end to end and writes its outputs', () => {
  const out = join(tmp(), 'demo');
  const r = run(['demo', '--out', out]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Demo finished/);
  for (const f of ['purchase-request.bpmn', 'simulation-comparison.csv', 'instances.csv', 'tasks.csv', 'backup.json']) assert.ok(existsSync(join(out, f)), f);
});

test('recentMonday puts the whole seeded window before today, starting on a Monday 09:00 UTC', async () => {
  const { recentMonday } = await import('../src/cli/history.js');
  for (const now of [Date.UTC(2026, 11, 18, 5, 0), Date.UTC(2026, 11, 20, 23, 59), Date.UTC(2027, 0, 4, 0, 1)]) {
    for (const days of [1, 3, 10, 14]) {
      const start = recentMonday(now, days);
      const d = new Date(start);
      assert.equal(d.getUTCDay(), 1);
      assert.equal(d.getUTCHours(), 9);
      assert.ok(start + days * 86_400_000 < now, `window must end before now (days ${days})`);
      assert.ok(now - start < (days + 9) * 86_400_000, 'and not drift far into the past');
    }
  }
});
