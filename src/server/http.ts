// Small HTTP helpers: errors, JSON bodies, the route table and the static file server.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';

export class HttpError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string, public readonly details: unknown[] = [], public readonly headers: Record<string, string> = {}) {
    super(message);
  }
}

/** A JSON body larger than this is refused before parsing (BPMN imports arrive inside JSON). */
export const MAX_BODY = 3 * 1024 * 1024;

/** Non-JSON answers: CSV, XML, Prometheus text. */
export interface TextPayload { contentType: string; text: string; filename?: string }
/** Long-lived answers (server-sent events) take over the response. */
export interface StreamPayload { stream: (res: ServerResponse) => void }

export const isText = (p: unknown): p is TextPayload => !!p && typeof p === 'object' && 'contentType' in p && 'text' in p;
export const isStream = (p: unknown): p is StreamPayload => !!p && typeof p === 'object' && 'stream' in p;

export function sendJson(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(text);
}

export function sendText(res: ServerResponse, status: number, p: TextPayload, headers: Record<string, string> = {}): void {
  const h: Record<string, string> = { 'Content-Type': `${p.contentType}; charset=utf-8`, 'Cache-Control': 'no-store', ...headers };
  if (p.filename) h['Content-Disposition'] = `attachment; filename="${p.filename.replace(/[^A-Za-z0-9._-]/g, '_')}"`;
  res.writeHead(status, h);
  res.end(p.text);
}

export function readJson(req: IncomingMessage, limit = MAX_BODY): Promise<unknown> {
  return new Promise((done, fail) => {
    let size = 0;
    let failed = false;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      if (failed) return;
      size += c.length;
      if (size > limit) {
        failed = true;
        fail(new HttpError(413, 'too_large', `The request body is larger than ${Math.round(limit / 1024 / 1024)} MiB.`));
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (failed) return;
      if (!chunks.length) return done(undefined);
      try { done(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { fail(new HttpError(400, 'invalid_json', 'The body is not valid JSON.')); }
    });
    req.on('error', fail);
  });
}

export type Params = string[];

export class Router<H> {
  private routes: { method: string; pattern: string; re: RegExp; handler: H }[] = [];

  add(method: string, pattern: string, handler: H): void {
    const re = new RegExp('^' + pattern.replace(/:[a-z]+/g, '([A-Za-z0-9_.-]+)') + '$');
    this.routes.push({ method, pattern, re, handler });
  }

  /** null when no path matches; 'method' when the path exists for another method. */
  match(method: string, path: string): { handler: H; params: Params; pattern: string } | 'method' | null {
    let known = false;
    for (const r of this.routes) {
      const hit = r.re.exec(path);
      if (!hit) continue;
      known = true;
      if (r.method === method) return { handler: r.handler, params: hit.slice(1), pattern: r.pattern };
    }
    return known ? 'method' : null;
  }

  list(): { method: string; pattern: string }[] {
    return this.routes.map(({ method, pattern }) => ({ method, pattern }));
  }
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.png': 'image/png', '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

export const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

export function serveStatic(res: ServerResponse, root: string | null, pathname: string): void {
  res.setHeader('Content-Security-Policy', CSP);
  if (!root) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(FALLBACK);
    return;
  }
  let rel: string;
  try { rel = decodeURIComponent(pathname); } catch { rel = '/'; }
  if (rel.includes('\0')) rel = '/';
  let file = normalize(join(root, rel));
  if (!(file === root || file.startsWith(root + sep)) || !existsSync(file) || !statSync(file).isFile()) {
    file = join(root, 'index.html'); // single-page app routes
  }
  const ext = extname(file);
  const cache = ext === '.html' ? 'no-cache' : /\.[0-9a-z]{8,}\.(js|css)$/i.test(file) ? 'public, max-age=31536000, immutable' : 'no-cache';
  res.writeHead(200, { 'Content-Type': TYPES[ext] ?? 'application/octet-stream', 'Cache-Control': cache });
  res.end(readFileSync(file));
}

const FALLBACK = `<!doctype html><html lang="en"><meta charset="utf-8"><title>WorkflowArchitect API</title>
<body style="font-family:system-ui;max-width:42rem;margin:3rem auto;line-height:1.5;color:#1d2b2f">
<h1>WorkflowArchitect API is running</h1>
<p>The Angular studio has not been built yet. From the repository folder run:</p>
<pre>npm run web:install
npm run web:build</pre>
<p>Then restart <code>npm run serve</code> and reload this page. The API lives under <code>/api/v1</code>; try <code>/api/v1/health/live</code>.</p>
</body></html>`;
