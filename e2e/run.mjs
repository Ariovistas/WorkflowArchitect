#!/usr/bin/env node
// Seeds a throwaway data folder with ten days of history, serves the built API and studio on
// 127.0.0.1:4199 and runs the Playwright suite against it. Usage: node e2e/run.mjs [playwright args]
// Needs: npm run build, npm run web:build, and npm --prefix e2e ci (+ npx playwright install chromium).
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const port = process.env.E2E_PORT ?? '4199';
const env = { ...process.env, WA_DEMO_PASSWORD: 'e2e-demo-password', WA_LOG: '0' };
const data = mkdtempSync(join(tmpdir(), 'wa-e2e-'));
const cli = join(root, 'dist/src/cli/main.js');

const seed = spawnSync(process.execPath, [cli, 'seed-history', '--data', data, '--days', '10'], { env, stdio: 'inherit' });
if (seed.status !== 0) process.exit(seed.status ?? 1);

const server = spawn(process.execPath, [cli, 'serve', '--port', port, '--data', data, '--quiet'], { env, stdio: ['ignore', 'inherit', 'inherit'] });
const base = `http://127.0.0.1:${port}`;
let ok = false;
for (let i = 0; i < 50 && !ok; i++) {
  try { ok = (await fetch(`${base}/api/v1/health/ready`)).ok; } catch { /* not up yet */ }
  if (!ok) await new Promise((r) => setTimeout(r, 200));
}
if (!ok) { server.kill(); console.error('The server did not start.'); process.exit(1); }

const args = process.argv.slice(2);
const pw = spawnSync('npx', ['playwright', 'test', ...(args.length ? args : ['--project=flows'])], {
  cwd: join(root, 'e2e'), env: { ...env, BASE_URL: base, E2E_PASSWORD: env.WA_DEMO_PASSWORD }, stdio: 'inherit',
});
server.kill('SIGTERM');
await new Promise((r) => server.once('exit', r));
rmSync(data, { recursive: true, force: true });
process.exit(pw.status ?? 1);
