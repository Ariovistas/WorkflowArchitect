// Shared test helpers: boot the API in-process on a loopback port with a virtual clock.
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp, type AppOptions } from '../src/server/app.js';

export type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
export const T0 = Date.UTC(2026, 0, 5, 9, 0, 0);
export const DEMO_PASSWORD = 'test-only-password';

/** Header identity (X-Demo-User), for tests that are not about sign-in. */
export async function boot(dataDir: string | null = null, clock = { t: T0 }, extra: Partial<AppOptions> = {}) {
  const app = createApp({ dataDir, now: () => clock.t, timerIntervalMs: 0, auth: 'header', demoPassword: DEMO_PASSWORD, ...extra });
  await new Promise<void>((done) => app.server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const raw = (path: string, init: RequestInit = {}) => fetch(origin + '/api/v1' + path, init);
  const call = async (user: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<[number, Json, Headers]> => {
    const res = await raw(path, {
      method, headers: { 'X-Demo-User': user, 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    try { return [res.status, JSON.parse(text), res.headers]; } catch { return [res.status, text, res.headers]; }
  };
  const ok = async (user: string, method: string, path: string, body?: unknown, headers?: Record<string, string>) => {
    const [status, json] = await call(user, method, path, body, headers);
    assert.ok(status < 300, `${method} ${path} -> ${status} ${JSON.stringify(json)}`);
    return json;
  };
  return { app, call, ok, raw, origin, clock };
}

export type Booted = Awaited<ReturnType<typeof boot>>;

/** A browser-like client: signs in, keeps the cookie and sends the CSRF token on writes. */
export async function signIn(origin: string, username: string, password = DEMO_PASSWORD) {
  const res = await fetch(origin + '/api/v1/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }),
  });
  const body = await res.json() as Json;
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
  const call = async (method: string, path: string, payload?: unknown, headers: Record<string, string> = {}): Promise<[number, Json]> => {
    const r = await fetch(origin + '/api/v1' + path, {
      method, headers: { Cookie: cookie, 'Content-Type': 'application/json', ...(method === 'GET' ? {} : { 'X-CSRF-Token': body.csrfToken }), ...headers },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    const text = await r.text();
    try { return [r.status, JSON.parse(text)]; } catch { return [r.status, text]; }
  };
  return { status: res.status, body, cookie, csrf: body.csrfToken as string, setCookie: res.headers.get('set-cookie'), call };
}

export const PR1 = '/projects/p1/processes/pr1';

export async function publish(b: Booted, path = PR1, author = 'ana', reviewer = 'rui') {
  void author;
  const [, v] = await b.call(author, 'POST', `${path}/validate`);
  const [s, r] = await b.call(reviewer, 'POST', `${path}/publish`, { draftRev: v.draftRev, semanticHash: v.semanticHash });
  assert.equal(s, 201, JSON.stringify(r));
  return r;
}

export async function claimComplete(b: Booted, user: string, values: Record<string, unknown>, project = 'p1') {
  const [, tasks] = await b.call(user, 'GET', `/projects/${project}/tasks?mine=1`);
  assert.equal(tasks.length, 1, `${user} should have one task, has ${tasks.length}`);
  const t = tasks[0];
  const [s1, c] = await b.call(user, 'POST', `/projects/${project}/tasks/${t.id}/claim`, { rowVersion: t.rowVersion });
  assert.equal(s1, 200, JSON.stringify(c));
  const [s2, d] = await b.call(user, 'POST', `/projects/${project}/tasks/${t.id}/complete`, { rowVersion: c.task.rowVersion, values });
  assert.equal(s2, 200, JSON.stringify(d));
  return d;
}
