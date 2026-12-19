#!/usr/bin/env node
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile, defaultScenarioFor, importBpmn, simulate, toBpmnXml, type ProcessModel, type Scenario } from '../core/index.js';
import { createApp } from '../server/app.js';
import { hashPassword } from '../server/auth.js';
import { DEFAULT_DEMO_PASSWORD, seedWith } from '../server/seed.js';
import { Store, checkBackup, makeBackup, verifyState, type BackupFile, type State } from '../server/store.js';
import { runDemo } from './demo.js';
import { recentMonday, seedHistory } from './history.js';

export const VERSION = '1.0.0';

const HELP = `WorkflowArchitect ${VERSION}

Usage:
  workflowarchitect demo [--out DIR]                    walk through design, review, simulation and execution
  workflowarchitect serve [options]                     start the API and the studio
      --port 4170 --host 127.0.0.1 --data DIR --static DIR
      --dev-header-auth       also accept X-Demo-User (local development only)
      --no-demo-hints         hide demo account names on the sign-in page
      --quiet                 no request log lines
  workflowarchitect seed-history --data DIR [--days 10] [--start YYYY-MM-DD]
                                                        fill a new data folder with synthetic cases (ends before today)
  workflowarchitect set-password USER --data DIR        read a new password from stdin (server stopped)
  workflowarchitect verify --data DIR                   check the data file (keys, digests, event chains, timers)
  workflowarchitect backup --data DIR --out FILE        write a checksummed backup (no sessions)
  workflowarchitect verify-backup FILE                  check a backup without touching any data
  workflowarchitect restore FILE --data DIR [--force]   verify, then replace the data folder's state
  workflowarchitect validate MODEL.json                 compile a model and print diagnostics
  workflowarchitect simulate MODEL.json [SCENARIO.json]
  workflowarchitect export-bpmn MODEL.json              print restricted BPMN 2.0 XML
  workflowarchitect import-bpmn FILE.bpmn [--map-conditions] [--out MODEL.json]
  workflowarchitect --version

Environment: WA_PORT, WA_HOST, WA_DATA_DIR, WA_STATIC_DIR, WA_DEMO_PASSWORD, WA_DEMO_HINTS=0, WA_SECURE_COOKIES=1, WA_LOG=0
Exit codes: 0 ok, 1 unexpected error, 2 rejected input, 3 integrity problem, 4 usage.
`;

function flag(args: string[], name: string, fallback: string): string {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
const has = (args: string[], name: string) => args.includes(name);
function usage(msg: string): never { console.error(msg); process.exit(4); }

function readModel(path: string | undefined): ProcessModel {
  if (!path) usage('Give a model file.');
  return JSON.parse(readFileSync(path, 'utf8')) as ProcessModel;
}

function dataDirOf(args: string[]): string {
  const d = flag(args, '--data', process.env.WA_DATA_DIR ?? '');
  if (!d) usage('Give the data folder with --data DIR.');
  return resolve(d);
}

function existing(dataDir: string): Store {
  if (!existsSync(join(dataDir, 'workflowarchitect.json'))) { console.error(`No data file in ${dataDir}.`); process.exit(2); }
  return new Store(dataDir, () => undefined);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

const isLoopback = (h: string) => h === '127.0.0.1' || h === 'localhost' || h === '::1';

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  switch (cmd) {
    case 'demo':
      await runDemo(flag(args, '--out', 'workflowarchitect-demo-out'));
      return;
    case 'serve': {
      const port = Number(flag(args, '--port', process.env.WA_PORT ?? '4170'));
      const host = flag(args, '--host', process.env.WA_HOST ?? '127.0.0.1');
      const dataDir = resolve(flag(args, '--data', process.env.WA_DATA_DIR ?? '.workflowarchitect-data'));
      const here = dirname(fileURLToPath(import.meta.url));
      const staticDir = resolve(flag(args, '--static', process.env.WA_STATIC_DIR ?? resolve(here, '../../../apps/web/dist/workflowarchitect-web/browser')));
      const password = process.env.WA_DEMO_PASSWORD || DEFAULT_DEMO_PASSWORD;
      const headerAuth = has(args, '--dev-header-auth');
      const fresh = !existsSync(join(dataDir, 'workflowarchitect.json'));
      if (!isLoopback(host)) {
        if (headerAuth) usage('--dev-header-auth is only allowed on 127.0.0.1.');
        if (fresh && password === DEFAULT_DEMO_PASSWORD) usage('Set WA_DEMO_PASSWORD before serving a new data folder beyond this machine.');
      }
      const quiet = has(args, '--quiet') || process.env.WA_LOG === '0';
      const app = createApp({
        dataDir, staticDir, auth: headerAuth ? 'header' : 'session', demoPassword: password,
        demoHints: !has(args, '--no-demo-hints') && process.env.WA_DEMO_HINTS !== '0',
        secureCookies: process.env.WA_SECURE_COOKIES === '1',
        log: quiet ? undefined : (line) => console.log(JSON.stringify(line)),
      });
      app.server.listen(port, host, () => {
        console.log(`WorkflowArchitect ${VERSION} on http://${host}:${port}  (data: ${dataDir})`);
        if (fresh) console.log(`New data folder: demo accounts ana, rui, pat, mo, lee, fin, cleo, hana, ivo, fay and obs share the password from WA_DEMO_PASSWORD${password === DEFAULT_DEMO_PASSWORD ? ` (default "${DEFAULT_DEMO_PASSWORD}")` : ''}.`);
        if (app.store.migratedOnLoad) console.log(`Upgraded the data file from schema ${app.store.loadedSchema}; the old file was kept next to it.`);
        if (headerAuth) console.log('Warning: X-Demo-User header sign-in is on. Local development only.');
      });
      const stop = () => { void app.close().then(() => process.exit(0)); };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      return;
    }
    case 'seed-history': {
      const dataDir = dataDirOf(args);
      if (existsSync(join(dataDir, 'workflowarchitect.json'))) usage(`${dataDir} already has data. Pick a new folder.`);
      const days = Number(flag(args, '--days', '10'));
      if (!Number.isInteger(days) || days < 1 || days > 60) usage('--days must be a whole number from 1 to 60.');
      const startFlag = flag(args, '--start', '');
      let start: number;
      if (startFlag) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(startFlag) || Number.isNaN(Date.parse(`${startFlag}T09:00:00Z`))) usage('--start must be a date like 2026-01-05.');
        start = Date.parse(`${startFlag}T09:00:00Z`);
      } else {
        start = recentMonday(Date.now(), days);
      }
      await seedHistory({ dataDir, days, start, demoPassword: process.env.WA_DEMO_PASSWORD || DEFAULT_DEMO_PASSWORD });
      console.log(`Done. Start it with: workflowarchitect serve --data ${dataDir}`);
      return;
    }
    case 'set-password': {
      const user = args[0];
      if (!user || user.startsWith('--')) usage('Name the user: set-password USER --data DIR');
      const dataDir = dataDirOf(args);
      const password = (await readStdin()).replace(/\r?\n$/, '');
      if (password.length < 12) { console.error('Use at least 12 characters.'); process.exit(2); }
      const store = new Store(dataDir, seedWith(process.env.WA_DEMO_PASSWORD || DEFAULT_DEMO_PASSWORD));
      if (!store.read().users.some((u) => u.id === user)) { console.error(`No user ${user}.`); process.exit(2); }
      const hash = hashPassword(password);
      await store.transact((s) => {
        s.users.find((u) => u.id === user)!.passwordHash = hash;
        s.sessions = s.sessions.filter((x) => x.userId !== user); // sign out everywhere
      });
      console.log(`Password for ${user} changed; their sessions were signed out.`);
      return;
    }
    case 'verify': {
      const store = existing(dataDirOf(args));
      const s = store.read() as State;
      const issues = verifyState(s);
      for (const i of issues) console.log(`PROBLEM ${i.code}: ${i.message}`);
      console.log(issues.length ? `${issues.length} problem(s) found.` : `OK: ${s.projects.length} projects, ${s.processes.length} processes, ${s.instances.length} instances, every event chain intact.`);
      process.exit(issues.length ? 3 : 0);
      return;
    }
    case 'backup': {
      const out = flag(args, '--out', '');
      if (!out) usage('Give --out FILE.');
      const store = existing(dataDirOf(args));
      const b = makeBackup(store.read() as State, Date.now());
      writeFileSync(out, JSON.stringify(b), { mode: 0o600 });
      console.log(`Backup written to ${out}: ${b.counts.processes} processes, ${b.counts.versions} versions, ${b.counts.instances} instances, ${b.counts.events} events. Checksum ${b.stateSha256.slice(0, 19)}...`);
      return;
    }
    case 'verify-backup': {
      if (!args[0]) usage('Give the backup file.');
      const r = checkBackup(JSON.parse(readFileSync(args[0], 'utf8')) as BackupFile);
      for (const i of r.issues) console.log(`PROBLEM ${i.code}: ${i.message}`);
      console.log(r.ok ? 'OK: checksum, schema, references, digests, event chains and recompiles all pass.' : 'The backup failed verification.');
      process.exit(r.ok ? 0 : 3);
      return;
    }
    case 'restore': {
      const file = args[0];
      if (!file || file.startsWith('--')) usage('restore FILE --data DIR [--force]');
      const dataDir = dataDirOf(args);
      const r = checkBackup(JSON.parse(readFileSync(file, 'utf8')) as BackupFile);
      if (!r.ok || !r.state) {
        for (const i of r.issues) console.log(`PROBLEM ${i.code}: ${i.message}`);
        console.error('Not restored: the backup failed verification. The data folder is unchanged.');
        process.exit(3);
      }
      const target = join(dataDir, 'workflowarchitect.json');
      if (existsSync(target)) {
        if (!has(args, '--force')) usage(`${dataDir} already has data. Stop the server and add --force to replace it.`);
        renameSync(target, `${target}.pre-restore-${Date.now()}.bak`);
      }
      const store = new Store(dataDir, () => undefined);
      await store.replace(r.state);
      console.log(`Restored ${r.state.instances.length} instances into ${dataDir}. Everyone must sign in again.`);
      return;
    }
    case 'validate': {
      const r = compile(readModel(args[0]));
      for (const d of r.diagnostics) console.log(`${d.severity.toUpperCase()} ${d.code}${d.nodeId ? ` node=${d.nodeId}` : ''}${d.edgeId ? ` edge=${d.edgeId}` : ''}: ${d.message}\n  fix: ${d.remediation}`);
      console.log(r.ok ? `OK ${r.semanticHash}` : 'REJECTED');
      process.exit(r.ok ? 0 : 2);
      return;
    }
    case 'simulate': {
      const r = compile(readModel(args[0]));
      if (!r.ir) { console.error('The model does not compile; run validate first.'); process.exit(2); }
      const scenario: Scenario = args[1] ? { ...defaultScenarioFor(r.ir), ...JSON.parse(readFileSync(args[1], 'utf8')) } : defaultScenarioFor(r.ir);
      const result = simulate(r.ir, scenario);
      console.log(JSON.stringify({ complete: result.complete, summary: result.summary }, null, 2));
      return;
    }
    case 'export-bpmn':
      process.stdout.write(toBpmnXml(readModel(args[0])));
      return;
    case 'import-bpmn': {
      if (!args[0]) usage('Give a .bpmn file.');
      const r = importBpmn(readFileSync(args[0], 'utf8'), { mapConditionText: has(args, '--map-conditions') });
      for (const d of r.diagnostics) console.log(`${d.severity.toUpperCase()} ${d.code}${d.elementId ? ` ${d.elementId}` : ''}${d.line ? ` (line ${d.line})` : ''}: ${d.message}`);
      if (!r.ok || !r.model) { console.log('REJECTED: nothing was written.'); process.exit(2); }
      const c = compile(r.model);
      console.log(`Imported ${r.stats.nodes} nodes, ${r.stats.edges} edges, ${r.stats.lanes} lanes; the compiler ${c.ok ? `accepts it (${c.semanticHash})` : 'rejects it'}.`);
      const out = flag(args, '--out', '');
      if (out) { writeFileSync(out, JSON.stringify(r.model, null, 2) + '\n'); console.log(`Wrote ${out}`); }
      process.exit(c.ok ? 0 : 2);
      return;
    }
    case '--version':
    case 'version':
      console.log(VERSION);
      return;
    default:
      console.log(HELP);
      process.exit(cmd && cmd !== 'help' && cmd !== '--help' ? 4 : 0);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
