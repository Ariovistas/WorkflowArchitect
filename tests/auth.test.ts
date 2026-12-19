import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO_PASSWORD, T0, boot, signIn } from './helpers.js';
import { LoginThrottle, hashPassword, readCookie, safeEqual, sessionCookie, verifyPassword } from '../src/server/auth.js';

const sessionApp = (clock = { t: T0 }, extra = {}) => boot(null, clock, { auth: 'session', ...extra });

test('passwords are stored as salted scrypt hashes and verify only the right password', () => {
  const h = hashPassword('correct horse battery');
  assert.match(h, /^scrypt\$/);
  assert.notEqual(h, hashPassword('correct horse battery'), 'a new salt each time');
  assert.equal(verifyPassword('correct horse battery', h), true);
  assert.equal(verifyPassword('correct horse batterz', h), false);
  assert.equal(verifyPassword('anything', null), false);
  assert.equal(verifyPassword('anything', 'not-a-hash'), false);
});

test('safeEqual compares without short-circuiting on length', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 'abcd'), false);
});

test('cookies are parsed by name and the session cookie is HttpOnly and SameSite=Strict', () => {
  const tok = 'A'.repeat(43);
  assert.equal(readCookie(`a=1; wa_session=${tok}; b=2`, 'wa_session'), tok);
  assert.equal(readCookie('wa_session=short', 'wa_session'), null, 'malformed values are ignored');
  assert.equal(readCookie(`wa_session=${'a'.repeat(30)};x`, 'wa_session'), 'a'.repeat(30));
  assert.equal(readCookie(undefined, 'wa_session'), null);
  assert.equal(readCookie(`wa_sessionx=${tok}`, 'wa_session'), null);
  const c = sessionCookie('tok', { secure: false, maxAgeSec: 60 });
  assert.match(c, /HttpOnly/);
  assert.match(c, /SameSite=Strict/);
  assert.doesNotMatch(c, /Secure/);
  assert.match(sessionCookie('tok', { secure: true, maxAgeSec: 60 }), /; Secure/);
});

test('the login throttle blocks after five failures per key and forgets after the window', () => {
  const t = new LoginThrottle(5, 60_000);
  for (let i = 0; i < 5; i++) t.fail(['u:ana'], 1000 + i);
  assert.ok((t.blocked(['u:ana'], 2000) ?? 0) > 0);
  assert.equal(t.blocked(['u:rui'], 2000), null);
  assert.equal(t.blocked(['u:ana'], 1000 + 60_001 + 5), null);
  t.fail(['u:x'], 0);
  t.succeed(['u:x']);
  assert.equal(t.blocked(['u:x'], 1), null);
});

test('sign-in returns a session cookie and a CSRF token', async () => {
  const b = await sessionApp();
  try {
    const s = await signIn(b.origin, 'ana');
    assert.equal(s.status, 200);
    assert.match(s.setCookie ?? '', /^wa_session=[A-Za-z0-9_-]{30,};/);
    assert.match(s.setCookie ?? '', /HttpOnly/);
    assert.equal(typeof s.csrf, 'string');
    assert.equal(s.body.user.id, 'ana');
    const [st, me] = await s.call('GET', '/auth/session');
    assert.equal(st, 200);
    assert.equal(me.mode, 'session');
    assert.equal(me.csrfToken, s.csrf);
  } finally { await b.app.close(); }
});

test('usernames are matched case-insensitively', async () => {
  const b = await sessionApp();
  try { assert.equal((await signIn(b.origin, 'ANA')).status, 200); } finally { await b.app.close(); }
});

test('a wrong password and an unknown user get the same answer', async () => {
  const b = await sessionApp();
  try {
    const wrong = await signIn(b.origin, 'ana', 'nope-nope-nope');
    const ghost = await signIn(b.origin, 'ghost', DEMO_PASSWORD);
    assert.equal(wrong.status, 401);
    assert.equal(ghost.status, 401);
    assert.equal(wrong.body.message, ghost.body.message);
    assert.equal(wrong.setCookie, null);
  } finally { await b.app.close(); }
});

test('repeated failures are throttled with Retry-After, then allowed again later', async () => {
  const clock = { t: T0 };
  const b = await sessionApp(clock);
  try {
    for (let i = 0; i < 5; i++) assert.equal((await signIn(b.origin, 'rui', 'bad-password-1')).status, 401);
    const res = await fetch(b.origin + '/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'rui', password: DEMO_PASSWORD }) });
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers.get('retry-after')) > 0);
    clock.t += 6 * 60_000;
    assert.equal((await signIn(b.origin, 'rui')).status, 200);
  } finally { await b.app.close(); }
});

test('writes with a session need the CSRF token', async () => {
  const b = await sessionApp();
  try {
    const s = await signIn(b.origin, 'ana');
    const post = (headers: Record<string, string>) => fetch(b.origin + '/api/v1/projects', { method: 'POST', headers: { Cookie: s.cookie, 'Content-Type': 'application/json', ...headers }, body: '{"name":"CSRF check"}' });
    const none = await post({});
    assert.equal(none.status, 403);
    assert.equal(((await none.json()) as { code: string }).code, 'csrf');
    assert.equal((await post({ 'X-CSRF-Token': 'forged' })).status, 403);
    assert.equal((await post({ 'X-CSRF-Token': s.csrf })).status, 201);
  } finally { await b.app.close(); }
});

test('reads with a session do not need the CSRF token', async () => {
  const b = await sessionApp();
  try {
    const s = await signIn(b.origin, 'obs');
    const res = await fetch(b.origin + '/api/v1/projects', { headers: { Cookie: s.cookie } });
    assert.equal(res.status, 200);
  } finally { await b.app.close(); }
});

test('the X-Demo-User header is ignored in session mode', async () => {
  const b = await sessionApp();
  try {
    const res = await fetch(b.origin + '/api/v1/projects', { headers: { 'X-Demo-User': 'ana' } });
    assert.equal(res.status, 401);
  } finally { await b.app.close(); }
});

test('cross-origin and cross-site writes are refused before anything else', async () => {
  const b = await sessionApp();
  try {
    const s = await signIn(b.origin, 'ana');
    const post = (headers: Record<string, string>) => fetch(b.origin + '/api/v1/projects', { method: 'POST', headers: { Cookie: s.cookie, 'X-CSRF-Token': s.csrf, 'Content-Type': 'application/json', ...headers }, body: '{"name":"x"}' });
    assert.equal((await post({ Origin: 'https://evil.example' })).status, 403);
    assert.equal((await post({ Origin: 'null' })).status, 403);
    assert.equal((await post({ 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal((await post({ Origin: b.origin, 'Sec-Fetch-Site': 'same-origin' })).status, 201);
  } finally { await b.app.close(); }
});

test('sign-out ends the session and clears the cookie', async () => {
  const b = await sessionApp();
  try {
    const s = await signIn(b.origin, 'ana');
    const res = await fetch(b.origin + '/api/v1/auth/logout', { method: 'POST', headers: { Cookie: s.cookie, 'X-CSRF-Token': s.csrf } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('set-cookie') ?? '', /Max-Age=0/);
    assert.equal((await s.call('GET', '/projects'))[0], 401);
  } finally { await b.app.close(); }
});

test('sessions expire after eight hours', async () => {
  const clock = { t: T0 };
  const b = await sessionApp(clock);
  try {
    const s = await signIn(b.origin, 'ana');
    clock.t += 7 * 3600_000;
    assert.equal((await s.call('GET', '/projects'))[0], 200);
    clock.t += 2 * 3600_000;
    assert.equal((await s.call('GET', '/projects'))[0], 401);
  } finally { await b.app.close(); }
});

test('only the ten newest sessions per person are kept', async () => {
  const b = await sessionApp();
  try {
    const first = await signIn(b.origin, 'mo');
    for (let i = 0; i < 10; i++) await signIn(b.origin, 'mo');
    assert.equal((await first.call('GET', '/projects'))[0], 401);
    assert.equal(b.app.store.read().sessions.filter((x) => x.userId === 'mo').length, 10);
  } finally { await b.app.close(); }
});

test('session tokens are stored hashed, never in clear', async () => {
  const b = await sessionApp();
  try {
    const s = await signIn(b.origin, 'ana');
    const token = s.cookie.split('=')[1];
    const raw = JSON.stringify(b.app.store.read());
    assert.ok(!raw.includes(token));
    assert.ok(!raw.includes(DEMO_PASSWORD));
  } finally { await b.app.close(); }
});

test('demo account hints are off unless switched on', async () => {
  const off = await sessionApp();
  const on = await sessionApp({ t: T0 }, { demoHints: true });
  try {
    const a = await (await fetch(off.origin + '/api/v1/auth/demo-users')).json() as { hints: boolean; users: unknown[] };
    const b = await (await fetch(on.origin + '/api/v1/auth/demo-users')).json() as { hints: boolean; users: { id: string }[] };
    assert.equal(a.hints, false);
    assert.equal(a.users.length, 0);
    assert.equal(b.hints, true);
    assert.ok(b.users.some((u) => u.id === 'ana'));
  } finally { await off.app.close(); await on.app.close(); }
});

test('a disabled account cannot sign in and its sessions stop working', async () => {
  const b = await sessionApp();
  try {
    const s = await signIn(b.origin, 'pat');
    const st = b.app.store.read();
    const next = structuredClone(st) as typeof st;
    (next.users.find((u) => u.id === 'pat') as { status: string }).status = 'disabled';
    await b.app.store.replace(next as never);
    assert.equal((await s.call('GET', '/projects'))[0], 401);
    assert.equal((await signIn(b.origin, 'pat')).status, 401);
  } finally { await b.app.close(); }
});
