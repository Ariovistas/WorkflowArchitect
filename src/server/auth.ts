// Sign-in, sessions and CSRF (plan S04 "Identity and sessions").
//  - passwords: scrypt from node:crypto (memory-hard; no custom crypto), per-user random salt
//  - sessions: 256-bit random id in an HttpOnly, SameSite=Strict cookie; only its SHA-256 is stored
//  - rotation on login, expiry, logout revocation
//  - CSRF: a per-session token that every state-changing request must echo in X-CSRF-Token
//  - throttling: failed sign-ins per account and per client address, uniform error text
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const N = 16384, R = 8, P = 1, KEYLEN = 32;

export function hashPassword(password: string, salt = randomBytes(16)): string {
  const key = scryptSync(password.normalize('NFC'), salt, KEYLEN, { N, r: R, p: P, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export function verifyPassword(password: string, stored: string | null): boolean {
  // Always do the same amount of work, even for unknown accounts, so timing does not reveal them.
  const parts = (stored ?? '').split('$');
  const ok = parts.length === 6 && parts[0] === 'scrypt';
  const n = ok ? Number(parts[1]) : N, r = ok ? Number(parts[2]) : R, p = ok ? Number(parts[3]) : P;
  if (![n, r, p].every((x) => Number.isSafeInteger(x) && x > 0) || n > 1 << 17 || r > 16 || p > 4) return false;
  const salt = ok ? Buffer.from(parts[4], 'base64url') : Buffer.alloc(16);
  const expected = ok ? Buffer.from(parts[5], 'base64url') : Buffer.alloc(KEYLEN);
  const actual = scryptSync(password.normalize('NFC'), salt, expected.length || KEYLEN, { N: n, r, p, maxmem: 64 * 1024 * 1024 });
  return ok && expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export const SESSION_COOKIE = 'wa_session';
export const SESSION_TTL_MS = 8 * 3600 * 1000;

export function sessionCookie(value: string, opts: { secure: boolean; maxAgeSec: number }): string {
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${opts.maxAgeSec}${opts.secure ? '; Secure' : ''}`;
}

export function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      const v = part.slice(i + 1).trim();
      return /^[A-Za-z0-9_-]{20,100}$/.test(v) ? v : null;
    }
  }
  return null;
}

/** Sliding-window throttle for failed sign-ins. In memory: a restart forgets it, as documented. */
export class LoginThrottle {
  private failures = new Map<string, number[]>();
  constructor(private readonly max = 5, private readonly windowMs = 5 * 60_000) {}

  blocked(keys: string[], now: number): number | null {
    let wait: number | null = null;
    for (const k of keys) {
      const list = (this.failures.get(k) ?? []).filter((t) => now - t < this.windowMs);
      this.failures.set(k, list);
      if (list.length >= this.max) {
        const w = this.windowMs - (now - list[0]);
        wait = Math.max(wait ?? 0, w);
      }
    }
    return wait;
  }

  fail(keys: string[], now: number): void {
    for (const k of keys) this.failures.set(k, [...(this.failures.get(k) ?? []), now].slice(-50));
  }

  succeed(keys: string[]): void {
    for (const k of keys) this.failures.delete(k);
  }
}

const cache = new Map<string, string>();
/**
 * Demo accounts all share one password. Hashing it once per process keeps tests and restarts
 * fast; every account still gets a stored scrypt hash (with a shared salt for this one value).
 */
export function demoHash(password: string): string {
  let h = cache.get(password);
  if (!h) { h = hashPassword(password); cache.set(password, h); }
  return h;
}
