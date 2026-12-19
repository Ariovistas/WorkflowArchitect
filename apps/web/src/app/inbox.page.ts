import { Component, DestroyRef, OnInit, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Api, TaskView, apiError, currentUser, liveActivity } from './api.service';

@Component({
  selector: 'wa-inbox',
  imports: [FormsModule],
  template: `
    <div class="row"><h1>My tasks</h1><span class="muted">as {{ user() }}</span><span class="spacer"></span><span class="pill" [class.ok]="live()">{{ live() ? 'live' : 'idle' }}</span><button (click)="load()">Refresh</button></div>
    <p class="muted">Tasks for your roles in this project. Claim one to work on it; release it to hand it back to the queue.</p>
    @if (message(); as m) { <div class="banner" [class]="'banner ' + m.kind" role="status">{{ m.text }}</div> }
    @if (tasks().length === 0) { <div class="card muted">Nothing waiting for you. New tasks for your roles appear here as soon as a case reaches them.</div> }
    @for (t of tasks(); track t.id) {
      <section class="card">
        <div class="row"><h3 style="margin:0">{{ t.label }}</h3>
          <span class="pill" [class]="'pill ' + t.status">{{ t.status }}</span>
          <span class="muted">{{ t.processName }}, case {{ t.instanceId }}, role {{ t.role }}</span>
          @if (t.instanceStatus !== 'RUNNING') { <span class="pill warning">case {{ t.instanceStatus.toLowerCase() }}</span> }
        </div>
        @if (contextKeys(t).length) {
          <table style="margin:.4rem 0"><tbody>
            @for (k of contextKeys(t); track k) { <tr><td class="muted mono">{{ k }}</td><td>{{ t.context[k] }}</td></tr> }
          </tbody></table>
        }
        @if (t.status === 'open') {
          <button class="primary" (click)="act(t, 'claim')">Claim</button>
        } @else if (t.assignee === user()) {
          <form (ngSubmit)="complete(t)" class="row" style="align-items:flex-end; flex-wrap: wrap">
            @for (f of t.fields; track f.variable) {
              <label class="field">{{ f.label }}{{ f.required ? '' : ' (optional)' }}
                @if (f.values) {
                  <select [name]="f.variable" [(ngModel)]="values[t.id][f.variable]" [required]="f.required">
                    <option [ngValue]="undefined">choose...</option>
                    @for (v of f.values; track v) { <option [ngValue]="v">{{ v }}</option> }
                  </select>
                } @else if (f.type === 'integer') {
                  <input type="number" step="1" [name]="f.variable" [(ngModel)]="values[t.id][f.variable]" [required]="f.required" />
                } @else if (f.type === 'boolean') {
                  <input type="checkbox" [name]="f.variable" [(ngModel)]="values[t.id][f.variable]" />
                } @else {
                  <input [name]="f.variable" [(ngModel)]="values[t.id][f.variable]" [required]="f.required" />
                }
              </label>
            }
            <button class="primary" type="submit">Complete</button>
            <button type="button" (click)="act(t, 'release')">Release</button>
          </form>
        } @else {
          <span class="muted">Claimed by {{ t.assignee }}.</span>
        }
      </section>
    }
  `,
})
export class InboxPage implements OnInit {
  readonly project = input.required<string>();
  private api = inject(Api);
  readonly user = currentUser;
  readonly tasks = signal<TaskView[]>([]);
  readonly message = signal<{ kind: 'ok' | 'err'; text: string } | null>(null);
  readonly live = signal(false);
  private destroyRef = inject(DestroyRef);
  private pending: ReturnType<typeof setTimeout> | null = null;
  values: Record<string, Record<string, unknown>> = {};

  ngOnInit(): void {
    this.load();
    const stop = liveActivity(this.project(), (e) => {
      this.live.set(true);
      if (e && e.kind !== 'instance.changed' && e.kind !== 'instance.started') return;
      if (this.pending) clearTimeout(this.pending);
      this.pending = setTimeout(() => this.load(), 400);
    });
    this.destroyRef.onDestroy(() => { stop(); if (this.pending) clearTimeout(this.pending); });
  }

  load(): void {
    this.api.tasks(this.project()).subscribe({
      next: (ts) => {
        for (const t of ts) this.values[t.id] ??= {};
        this.tasks.set(ts);
      },
      error: (e) => this.message.set({ kind: 'err', text: apiError(e).message }),
    });
  }

  contextKeys(t: TaskView): string[] { return Object.keys(t.context ?? {}); }

  act(t: TaskView, op: 'claim' | 'release'): void {
    this.api.taskAction(this.project(), t.id, op, t.rowVersion).subscribe({
      next: () => { this.message.set({ kind: 'ok', text: `${op === 'claim' ? 'Claimed' : 'Released'} "${t.label}".` }); this.load(); },
      error: (e) => { this.message.set({ kind: 'err', text: apiError(e).message }); this.load(); },
    });
  }

  complete(t: TaskView): void {
    const raw = this.values[t.id] ?? {};
    const values: Record<string, unknown> = {};
    for (const f of t.fields) {
      const v = raw[f.variable];
      if (v === undefined || v === '' || v === null) continue;
      values[f.variable] = f.type === 'integer' ? Number(v) : v;
    }
    // One key per completion attempt: a double click or a retry after a lost answer replays safely.
    const key = `complete-${t.id}-${t.rowVersion}`;
    this.api.taskAction(this.project(), t.id, 'complete', t.rowVersion, values, key).subscribe({
      next: () => { this.message.set({ kind: 'ok', text: `Completed "${t.label}".` }); delete this.values[t.id]; this.load(); },
      error: (e) => this.message.set({ kind: 'err', text: apiError(e).message }),
    });
  }
}
