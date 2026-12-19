import { Component, DestroyRef, OnInit, computed, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { Subject, interval, merge, of, startWith, switchMap, catchError } from 'rxjs';
import type { VariableDecl } from '@wa/core';
import { Api, InstanceDetail, InstanceSummary, Member, ProcessInfo, apiError, currentUser, liveActivity } from './api.service';
import type { Task } from '@wa/core';

@Component({
  selector: 'wa-instances',
  imports: [FormsModule],
  styles: [`
    .split { display: grid; grid-template-columns: 360px 1fr; gap: .8rem; align-items: start; }
    .list button { width: 100%; text-align: left; margin: .15rem 0; display: flex; gap: .5rem; align-items: center; }
    .list button.sel { border-color: var(--teal); }
    .timeline { list-style: none; padding: 0; margin: 0; max-height: 320px; overflow: auto; font-size: .9em; }
    .timeline li { padding: .2rem 0; border-bottom: 1px solid var(--line); }
  `],
  template: `
    <div class="row"><h1>Instances</h1><span class="pill" [class.ok]="live()">{{ live() ? 'live' : 'polling' }}</span><span class="spacer"></span>
      <label class="row">Show
        <select [(ngModel)]="status" (ngModelChange)="refresh$.next()" aria-label="Status filter">
          <option value="">all cases</option><option value="RUNNING">running</option><option value="PAUSED">paused</option>
          <option value="BLOCKED">blocked</option><option value="COMPLETED">completed</option><option value="CANCELLED">cancelled</option>
        </select></label></div>
    @if (message(); as m) { <div class="banner" [class]="'banner ' + m.kind" role="status">{{ m.text }}</div> }
    <div class="split">
      <div>
        <section class="card">
          <h2 style="margin-top:0">Start a case</h2>
          <label class="field">Process
            <select [(ngModel)]="processId" (ngModelChange)="loadInputs()">
              @for (p of processes(); track p.id) { <option [value]="p.id">{{ p.name }}{{ p.latestVersion ? ' (v' + p.latestVersion + ')' : ' (not published)' }}</option> }
            </select>
          </label>
          @for (v of inputs(); track v.name) {
            <label class="field">{{ v.name }}{{ v.name === 'requester' ? ' (your username if empty)' : '' }}
              @if (v.values) {
                <select [(ngModel)]="startValues[v.name]"><option [ngValue]="undefined">none</option>
                  @for (o of v.values; track o) { <option [ngValue]="o">{{ o }}</option> }</select>
              } @else if (v.type === 'integer') {
                <input type="number" step="1" [(ngModel)]="startValues[v.name]" />
              } @else if (v.type === 'boolean') {
                <input type="checkbox" [(ngModel)]="startValues[v.name]" />
              } @else {
                <input [(ngModel)]="startValues[v.name]" />
              }
            </label>
          }
          <button class="primary" (click)="start()" [disabled]="!processId">Start</button>
        </section>
        <section class="card list">
          <h2 style="margin-top:0">Cases</h2>
          @if (list().length === 0) { <p class="muted">No cases yet.</p> }
          @for (i of list(); track i.id) {
            <button [class.sel]="selectedId() === i.id" (click)="open(i.id)">
              <span class="mono">{{ i.id }}</span><span class="pill" [class]="'pill ' + i.status.toLowerCase()">{{ i.status }}</span>
              <span class="muted">{{ i.processName }} v{{ i.version }}, {{ i.openTasks }} tasks, {{ i.pendingTimers }} timers</span>
            </button>
          }
        </section>
      </div>

      <div>
        @if (detail(); as d) {
          <section class="card">
            <div class="row"><h2 style="margin:0">Case {{ d.id }}</h2><span class="pill" [class]="'pill ' + d.status.toLowerCase()">{{ d.status }}</span>
              <span class="muted">{{ d.processName }} v{{ d.version }}, started by {{ d.startedBy }} at {{ time(d.startedAt) }}</span></div>
            @if (d.blocked) { <div class="banner err">Blocked at {{ d.blocked.nodeId }}: {{ d.blocked.message }}</div> }
            <div class="row" style="margin:.5rem 0">
              <button (click)="cmd(d, 'pause')" [disabled]="d.status !== 'RUNNING'">Pause</button>
              <button (click)="cmd(d, 'resume')" [disabled]="d.status !== 'PAUSED'">Resume</button>
              <input [(ngModel)]="reason" placeholder="Reason for cancelling" aria-label="Reason for cancelling" />
              <button class="danger" (click)="cmd(d, 'cancel')" [disabled]="isEnded(d) || !reason.trim()">Cancel case</button>
              @if (!isAdmin()) { <span class="muted">Pause, resume, cancel and reassign need the admin role.</span> }
            </div>
            <h3>Data</h3>
            <table><tbody>@for (k of keys(d.data); track k) { <tr><td class="mono muted">{{ k }}</td><td>{{ d.data[k] }}</td></tr> }</tbody></table>
            <h3>Tasks</h3>
            <table><thead><tr><th>Task</th><th>Role</th><th>Status</th><th>Assignee</th><th></th></tr></thead><tbody>
              @for (t of d.tasks; track t.id) {
                <tr><td>{{ t.label }}</td><td>{{ t.role }}</td><td><span class="pill" [class]="'pill ' + t.status">{{ t.status }}</span></td><td>{{ t.assignee ?? '' }}</td>
                  <td>@if (isAdmin() && (t.status === 'open' || t.status === 'claimed')) { <button class="ghost" (click)="reassigning.set(t.id)">Reassign</button> }</td></tr>
                @if (reassigning() === t.id) {
                  <tr><td colspan="5">
                    <div class="row">
                      <select [(ngModel)]="reassignTo" aria-label="Reassign to">
                        <option value="">Choose who...</option>
                        @for (m of eligible(t); track m.userId) { <option [value]="m.userId">{{ m.name }}</option> }
                      </select>
                      <input [(ngModel)]="reassignReason" placeholder="Reason (kept in the audit trail)" aria-label="Reason for reassigning" maxlength="300" />
                      <button class="primary" (click)="reassign(t)" [disabled]="!reassignTo || !reassignReason.trim()">Reassign</button>
                      <button class="ghost" (click)="reassigning.set(null)">Cancel</button>
                    </div>
                    @if (!eligible(t).length) { <p class="muted">No other member has the {{ t.role }} task role.</p> }
                  </td></tr>
                }
              }
            </tbody></table>
            @if (d.timers.length) {
              <h3>Timers</h3>
              <table><tbody>@for (t of d.timers; track t.id) { <tr><td>{{ t.nodeId }}</td><td>due {{ time(t.dueAt) }}</td><td>{{ t.status }}</td></tr> }</tbody></table>
            }
            <h3>Where the case is</h3>
            <div class="row">@for (t of d.tokens; track t.id) {
              <span class="pill" [class.running]="t.status === 'ready' || t.status === 'waiting'" [title]="'token ' + t.id + (t.branch !== null ? ', branch ' + t.branch : '')">{{ t.nodeId }}: {{ t.status }}</span>
            }</div>
            <h3>History</h3>
            <ul class="timeline">
              @for (e of d.events; track e.seq) {
                <li><span class="mono muted">#{{ e.seq }} {{ time(e.ts) }}</span> {{ e.kind }} {{ e.nodeId ?? '' }} {{ e.edgeId ?? '' }} <span class="muted">{{ e.actor ?? 'system' }}</span></li>
              }
            </ul>
          </section>
        } @else {
          <div class="card muted">Pick a case to see its data, tasks, timers and history.</div>
        }
      </div>
    </div>
  `,
})
export class InstancesPage implements OnInit {
  readonly project = input.required<string>();
  private api = inject(Api);
  private destroyRef = inject(DestroyRef);
  readonly processes = signal<ProcessInfo[]>([]);
  readonly inputs = signal<VariableDecl[]>([]);
  readonly list = signal<InstanceSummary[]>([]);
  readonly selectedId = signal<string | null>(null);
  readonly detail = signal<InstanceDetail | null>(null);
  readonly message = signal<{ kind: 'ok' | 'err'; text: string } | null>(null);
  readonly refresh$ = new Subject<void>();
  readonly live = signal(false);
  readonly members = signal<Member[]>([]);
  readonly isAdmin = computed(() => this.members().some((m) => m.userId === currentUser() && m.role === 'admin'));
  readonly reassigning = signal<string | null>(null);
  reassignTo = '';
  reassignReason = '';
  status = '';
  processId = '';
  startValues: Record<string, unknown> = {};
  reason = '';

  ngOnInit(): void {
    this.api.processes(this.project()).subscribe({
      next: (ps) => {
        this.processes.set(ps);
        this.processId = ps.find((p) => p.latestVersion)?.id ?? ps[0]?.id ?? '';
        this.loadInputs();
      },
      error: (e) => this.message.set({ kind: 'err', text: apiError(e).message }),
    });
    this.api.members(this.project()).subscribe({ next: (m) => this.members.set(m), error: () => this.members.set([]) });
    // Live updates over Server-Sent Events; a slow poll covers proxies that block streaming.
    // switchMap drops a slow answer when a newer one is asked for.
    const stop = liveActivity(this.project(), () => { this.live.set(true); this.refresh$.next(); });
    this.destroyRef.onDestroy(stop);
    merge(interval(15000), this.refresh$).pipe(
      startWith(0),
      switchMap(() => this.api.instances(this.project(), this.status).pipe(catchError(() => of(null)))),
      takeUntilDestroyed(this.destroyRef),
    ).subscribe((l) => { if (l) this.list.set(l); });
    merge(interval(15000), this.refresh$).pipe(
      switchMap(() => {
        const id = this.selectedId();
        return id ? this.api.instance(this.project(), id).pipe(catchError(() => of(null))) : of(null);
      }),
      takeUntilDestroyed(this.destroyRef),
    ).subscribe((d) => { if (d && d.id === this.selectedId()) this.detail.set(d); });
  }

  loadInputs(): void {
    if (!this.processId) return;
    this.api.draft(this.project(), this.processId).subscribe({
      next: (d) => { this.inputs.set(d.model.variables.filter((v) => v.input)); this.startValues = {}; },
      error: () => this.inputs.set([]),
    });
  }

  start(): void {
    const input: Record<string, unknown> = {};
    for (const v of this.inputs()) {
      const raw = this.startValues[v.name];
      if (raw === undefined || raw === '' || raw === null) continue;
      input[v.name] = v.type === 'integer' ? Number(raw) : raw;
    }
    if (this.inputs().some((v) => v.name === 'requester') && input['requester'] === undefined) input['requester'] = currentUser();
    const key = `start-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    this.api.start(this.project(), this.processId, input, key).subscribe({
      next: (d) => { this.message.set({ kind: 'ok', text: `Started case ${d.id}.` }); this.open(d.id); this.refresh$.next(); },
      error: (e) => this.message.set({ kind: 'err', text: apiError(e).message }),
    });
  }

  open(id: string): void {
    this.selectedId.set(id);
    this.api.instance(this.project(), id).subscribe({ next: (d) => this.detail.set(d), error: (e) => this.message.set({ kind: 'err', text: apiError(e).message }) });
  }

  cmd(d: InstanceDetail, kind: 'pause' | 'resume' | 'cancel'): void {
    this.api.command(this.project(), d.id, kind, d.seq, kind === 'cancel' ? this.reason.trim() : undefined).subscribe({
      next: (x) => { this.detail.set(x); this.reason = ''; this.message.set({ kind: 'ok', text: `Case ${d.id}: ${kind} done.` }); this.refresh$.next(); },
      error: (e) => { this.message.set({ kind: 'err', text: apiError(e).message }); this.refresh$.next(); },
    });
  }

  eligible(t: Task): Member[] {
    return this.members().filter((m) => m.userId !== t.assignee && m.taskRoles.includes(t.role));
  }

  reassign(t: Task): void {
    this.api.reassign(this.project(), t.id, this.reassignTo, this.reassignReason.trim(), t.rowVersion).subscribe({
      next: () => {
        this.message.set({ kind: 'ok', text: `Reassigned "${t.label}" to ${this.reassignTo}.` });
        this.reassigning.set(null); this.reassignTo = ''; this.reassignReason = '';
        this.refresh$.next();
      },
      error: (e) => { this.message.set({ kind: 'err', text: apiError(e).message }); this.refresh$.next(); },
    });
  }

  isEnded(d: InstanceDetail): boolean { return d.status === 'COMPLETED' || d.status === 'CANCELLED'; }
  keys(o: Record<string, unknown>): string[] { return Object.keys(o); }
  time(t: number): string { return new Date(t).toLocaleString(); }
}
