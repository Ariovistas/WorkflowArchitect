import { HttpClient, HttpErrorResponse, HttpHeaders, HttpInterceptorFn } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { Observable, catchError, map, of, throwError } from 'rxjs';
import type {
  Diagnostic, Instance, ProcessModel, Scenario, SimulationResult, Task, Comparison,
  Change, ModelDiff, ObservedReport, Distribution, Histogram, ImportDiagnostic,
} from '@wa/core';
export type { Change, ModelDiff, ObservedReport, Distribution, Histogram, ImportDiagnostic };

export interface SessionInfo { user: UserInfo; csrfToken: string | null; expiresAt: number | null }

/** The signed-in person and the CSRF token for this session; the server re-checks every permission. */
export const session = signal<SessionInfo | null>(null);
export const currentUser = computed(() => session()?.user.id ?? '');

/** Same-origin requests only: adds the CSRF token to writes; a 401 sends the person back to sign-in. */
export const sessionInterceptor: HttpInterceptorFn = (req, next) => {
  if (!req.url.startsWith('/api/')) return next(req);
  const s = session();
  const write = req.method !== 'GET' && req.method !== 'HEAD';
  const out = write && s?.csrfToken ? req.clone({ setHeaders: { 'X-CSRF-Token': s.csrfToken } }) : req;
  const router = inject(Router);
  return next(out).pipe(catchError((e: unknown) => {
    if (e instanceof HttpErrorResponse && e.status === 401 && !req.url.includes('/auth/')) {
      session.set(null);
      void router.navigate(['/login'], { queryParams: { next: router.url } });
    }
    return throwError(() => e);
  }));
};

/** Route guard: asks the server once whether the cookie is still a valid session. */
export const signedIn: CanActivateFn = (_route, state) => {
  const router = inject(Router);
  if (session()) return true;
  return inject(Api).session().pipe(
    map((s) => { session.set(s); return true; }),
    catchError(() => of(router.createUrlTree(['/login'], { queryParams: { next: state.url } }))),
  );
};

export interface ApiError {
  code: string;
  message: string;
  details: unknown[];
}

export function apiError(e: unknown): ApiError {
  if (e instanceof HttpErrorResponse && e.error && typeof e.error === 'object' && 'code' in e.error) return e.error as ApiError;
  if (e instanceof HttpErrorResponse && e.status === 0) return { code: 'offline', message: 'The server cannot be reached. Is it running?', details: [] };
  return { code: 'unknown', message: e instanceof Error ? e.message : 'Unexpected error', details: [] };
}

export const errorText = (e: unknown): string => apiError(e).message;

export interface UserInfo { id: string; name: string; taskRoles: string[] }
export interface ProjectInfo { id: string; name: string; archived: boolean; role: string; processes: number; running: number }
export interface ProcessInfo {
  id: string; name: string; draftRev: number; draftAuthor: string; latestVersion: number | null; savedAt: number;
  review: 'none' | 'approved' | 'changes_requested'; importedFrom: { format: string; at: number; by: string; warnings: number } | null; instances: number;
}
export interface Member { userId: string; name: string; taskRoles: string[]; role: string; rev: number }
export interface ReviewRecord { draftRev: number; semanticHash: string; reviewer: string; decision: 'approved' | 'changes_requested'; comment: string; at: number }
export interface ReviewScreen {
  processId: string; name: string; draftRev: number; author: string; savedAt: number;
  compile: { ok: boolean; semanticHash: string | null; presentationHash: string | null; diagnostics: Diagnostic[] };
  against: { version: number; semanticHash: string; publishedAt: number; publishedBy: string } | null;
  diff: ModelDiff; reviews: ReviewRecord[]; canPublish: boolean; blockers: string[];
}
export interface ImportReport {
  ok: boolean; code?: string; message?: string; diagnostics: ImportDiagnostic[]; stats: Record<string, number>; id?: string; name?: string;
  compile: { ok: boolean; semanticHash: string | null; diagnostics: Diagnostic[] } | null; preview?: { title: string; nodes: number; edges: number };
}
export interface ScenarioRecord { id: string; processId: string; name: string; scenario: Scenario; createdAt: number; createdBy: string }
export interface AuditView {
  ok: boolean;
  instances: { instanceId: string; processId: string; version: number; events: number; ok: boolean; brokenAt: number | null; reason: string | null }[];
  processes: { id: string; name: string; reviews: number; versions: { version: number; publishedBy: string; publishedAt: number; semanticHash: string; recompiles: boolean }[] }[];
}
export interface ProjectEvent { seq: number; ts: number; kind: string; objectId: string; actor: string | null; projectId: string; instanceSeq?: number }
export interface Draft { rev: number; author: string; savedAt: number; model: ProcessModel }
export interface Validation { draftRev: number; ok: boolean; semanticHash: string | null; presentationHash: string | null; diagnostics: Diagnostic[] }
export interface VersionInfo { version: number; semanticHash: string; publishedAt: number; publishedBy: string; draftRev: number }
export interface SimRun { id: string; source: string; result: SimulationResult }
export interface InstanceSummary {
  id: string; processId: string; processName: string; version: number; status: Instance['status']; seq: number;
  startedAt: number; endedAt: number | null; startedBy: string; blocked: Instance['blocked']; openTasks: number; pendingTimers: number;
}
export interface InstanceDetail extends InstanceSummary {
  data: Record<string, unknown>;
  tokens: { id: string; nodeId: string; status: string; branch: number | null; depth: number }[];
  tasks: Task[];
  timers: Instance['timers'];
  events: Instance['events'];
}
export interface TaskView extends Omit<Task, 'fields'> {
  instanceId: string;
  processName: string;
  instanceStatus: string;
  context: Record<string, unknown>;
  fields: { variable: string; label: string; required: boolean; type?: string; values: string[] | null }[];
}

@Injectable({ providedIn: 'root' })
export class Api {
  private http = inject(HttpClient);

  login(username: string, password: string) { return this.http.post<SessionInfo>('/api/v1/auth/login', { username, password }); }
  logout() { return this.http.post<{ signedOut: boolean }>('/api/v1/auth/logout', {}); }
  session() { return this.http.get<SessionInfo>('/api/v1/auth/session'); }
  demoUsers() { return this.http.get<{ hints: boolean; users: { id: string; name: string }[] }>('/api/v1/auth/demo-users'); }
  users(): Observable<UserInfo[]> { return this.http.get<UserInfo[]>('/api/v1/users'); }

  members(p: string) { return this.http.get<Member[]>(`/api/v1/projects/${p}/members`); }
  setMember(p: string, user: string, role: string, rev?: number) { return this.http.put<Member>(`/api/v1/projects/${p}/members/${user}`, { role, rev }); }
  removeMember(p: string, user: string) { return this.http.delete<{ removed: string }>(`/api/v1/projects/${p}/members/${user}`); }
  archive(p: string, archived: boolean) { return this.http.post(`/api/v1/projects/${p}/${archived ? 'archive' : 'restore'}`, {}); }

  review(p: string, id: string) { return this.http.get<ReviewScreen>(`/api/v1/projects/${p}/processes/${id}/review`); }
  submitReview(p: string, id: string, draftRev: number, semanticHash: string, decision: 'approved' | 'changes_requested', comment: string) {
    return this.http.post<ReviewRecord>(`/api/v1/projects/${p}/processes/${id}/reviews`, { draftRev, semanticHash, decision, comment });
  }
  diff(p: string, id: string, from: string, to: string) { return this.http.get<ModelDiff & { from: string | null; to: string }>(`/api/v1/projects/${p}/processes/${id}/diff?from=${from}&to=${to}`); }
  importBpmn(p: string, xml: string, opts: { name?: string; mapConditionText: boolean; dryRun: boolean }) {
    return this.http.post<ImportReport>(`/api/v1/projects/${p}/imports`, { xml, ...opts });
  }

  scenarios(p: string, processId: string) { return this.http.get<ScenarioRecord[]>(`/api/v1/projects/${p}/scenarios?processId=${processId}`); }
  saveScenario(p: string, processId: string, name: string, scenario: Partial<Scenario>) {
    return this.http.post<ScenarioRecord>(`/api/v1/projects/${p}/scenarios`, { processId, name, scenario });
  }
  deleteScenario(p: string, id: string) { return this.http.delete(`/api/v1/projects/${p}/scenarios/${id}`); }
  histogram(p: string, simId: string) { return this.http.get<{ cycle: Distribution; histogram: Histogram; replications: number; note: string }>(`/api/v1/projects/${p}/simulations/${simId}/histogram`); }

  observed(p: string, processId = '') { return this.http.get<ObservedReport>(`/api/v1/projects/${p}/reports/observed${processId ? `?processId=${processId}` : ''}`); }
  audit(p: string) { return this.http.get<AuditView>(`/api/v1/projects/${p}/audit`); }
  activity(p: string, after = 0) { return this.http.get<{ head: number; gap: boolean; events: ProjectEvent[] }>(`/api/v1/projects/${p}/events?after=${after}`); }
  reassign(p: string, taskId: string, to: string, reason: string, rowVersion: number) {
    return this.http.post<{ task: TaskView }>(`/api/v1/projects/${p}/tasks/${taskId}/reassign`, { to, reason, rowVersion });
  }
  projects(): Observable<ProjectInfo[]> { return this.http.get<ProjectInfo[]>('/api/v1/projects'); }
  createProject(name: string) { return this.http.post<{ id: string }>('/api/v1/projects', { name }); }
  processes(p: string): Observable<ProcessInfo[]> { return this.http.get<ProcessInfo[]>(`/api/v1/projects/${p}/processes`); }
  createProcess(p: string, name: string, template: string) {
    return this.http.post<{ id: string }>(`/api/v1/projects/${p}/processes`, { name, template: template === 'blank' ? undefined : template });
  }

  draft(p: string, id: string) { return this.http.get<Draft>(`/api/v1/projects/${p}/processes/${id}/draft`); }
  saveDraft(p: string, id: string, rev: number, model: ProcessModel) {
    return this.http.put<{ rev: number; savedAt: number }>(`/api/v1/projects/${p}/processes/${id}/draft`, { model }, {
      headers: new HttpHeaders({ 'If-Match': `"${rev}"` }),
    });
  }
  validate(p: string, id: string) { return this.http.post<Validation>(`/api/v1/projects/${p}/processes/${id}/validate`, {}); }
  publish(p: string, id: string, draftRev: number, semanticHash: string) {
    return this.http.post<{ version: number }>(`/api/v1/projects/${p}/processes/${id}/publish`, { draftRev, semanticHash });
  }
  versions(p: string, id: string) { return this.http.get<VersionInfo[]>(`/api/v1/projects/${p}/processes/${id}/versions`); }
  exportBpmn(p: string, id: string) {
    return this.http.get(`/api/v1/projects/${p}/processes/${id}/export?format=bpmn`, { responseType: 'text' });
  }

  simulate(p: string, processId: string, scenario: Partial<Scenario>, scenarioId?: string, version?: number) {
    return this.http.post<SimRun>(`/api/v1/projects/${p}/simulations`, { processId, scenario, scenarioId, version });
  }
  compare(p: string, left: string, right: string) {
    return this.http.get<{ paired: boolean; rows: Comparison[] }>(`/api/v1/projects/${p}/simulations/compare?left=${left}&right=${right}`);
  }

  instances(p: string, status = '') { return this.http.get<InstanceSummary[]>(`/api/v1/projects/${p}/instances?limit=200${status ? `&status=${status}` : ''}`); }
  instance(p: string, id: string) { return this.http.get<InstanceDetail>(`/api/v1/projects/${p}/instances/${id}`); }
  start(p: string, processId: string, input: Record<string, unknown>, key: string) {
    return this.http.post<InstanceDetail>(`/api/v1/projects/${p}/instances`, { processId, input }, { headers: new HttpHeaders({ 'Idempotency-Key': key }) });
  }
  command(p: string, id: string, kind: 'pause' | 'resume' | 'cancel', expectedSeq: number, reason?: string) {
    return this.http.post<InstanceDetail>(`/api/v1/projects/${p}/instances/${id}/commands`, { kind, expectedSeq, reason });
  }

  tasks(p: string, all = false) { return this.http.get<TaskView[]>(`/api/v1/projects/${p}/tasks?${all ? 'scope=all' : 'mine=1'}`); }
  taskAction(p: string, taskId: string, op: 'claim' | 'release' | 'complete', rowVersion: number, values?: Record<string, unknown>, key?: string) {
    const headers = key ? new HttpHeaders({ 'Idempotency-Key': key }) : undefined;
    return this.http.post<{ task: TaskView }>(`/api/v1/projects/${p}/tasks/${taskId}/${op}`, { rowVersion, values }, { headers });
  }
}

export function minutes(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return 'n/a';
  if (ms < 60_000) return `${Math.round(ms / 1000)} s`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(1)} min`;
  return `${(ms / 3_600_000).toFixed(1)} h`;
}

export function download(name: string, text: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Live project activity over Server-Sent Events, with a slow poll as the fallback when a proxy
 * blocks streaming. The browser sends the session cookie because the stream is same-origin.
 */
export function liveActivity(projectId: string, onChange: (e: ProjectEvent | null) => void): () => void {
  let es: EventSource | null = null;
  let poll: ReturnType<typeof setInterval> | null = null;
  const startPolling = () => { if (!poll) poll = setInterval(() => onChange(null), 10_000); };
  try {
    es = new EventSource(`/api/v1/projects/${projectId}/stream`);
    es.addEventListener('change', (m) => onChange(JSON.parse((m as MessageEvent).data) as ProjectEvent));
    es.addEventListener('reset', () => onChange(null));
    es.addEventListener('revoked', () => { es?.close(); startPolling(); });
    es.onerror = () => { if (es?.readyState === EventSource.CLOSED) startPolling(); };
  } catch { startPolling(); }
  return () => { es?.close(); if (poll) clearInterval(poll); };
}
