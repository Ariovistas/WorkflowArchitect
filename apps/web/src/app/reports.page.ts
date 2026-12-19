import { Component, OnDestroy, OnInit, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Api, AuditView, ObservedReport, ProcessInfo, ProjectEvent, errorText, liveActivity, minutes } from './api.service';
import { HistogramChart } from './histogram.chart';

/**
 * Observed reports (plan C16): what actually happened to real cases, kept apart from simulated
 * numbers. Counts, cycle-time distribution, where work waits, the audit chain and live activity.
 */
@Component({
  selector: 'wa-reports',
  imports: [FormsModule, HistogramChart],
  template: `
    <div class="page">
      <div class="row">
        <h1>Reports</h1>
        <span class="pill ok">observed</span>
        <span class="spacer"></span>
        <label class="row">Process
          <select [(ngModel)]="processId" (ngModelChange)="load()" aria-label="Process filter">
            <option value="">All processes</option>
            @for (p of processes(); track p.id) { <option [value]="p.id">{{ p.name }}</option> }
          </select>
        </label>
        <a class="btn" [href]="csv('instances')" download>Cases CSV</a>
        <a class="btn" [href]="csv('tasks')" download>Tasks CSV</a>
      </div>
      <p class="muted">Measured from real case events. Simulation results live on each process's Simulation page and are never mixed in here.</p>
      @if (error()) { <div class="banner err" role="alert">{{ error() }}</div> }

      @if (report(); as r) {
        <div class="grid cols-4">
          <div class="card stat"><b>{{ r.counts.total }}</b><span>cases</span></div>
          <div class="card stat"><b>{{ r.counts.COMPLETED }}</b><span>completed</span></div>
          <div class="card stat"><b>{{ r.counts.RUNNING + r.counts.PAUSED }}</b><span>in flight ({{ r.counts.PAUSED }} paused)</span></div>
          <div class="card stat"><b>{{ m(r.cycle.p50Ms) }}</b><span>median cycle, p95 {{ m(r.cycle.p95Ms) }}</span></div>
        </div>
        @if (!r.completeness.complete) { <p class="banner warn">{{ r.completeness.note }}</p> }

        <div class="grid cols-2" style="margin-top:1rem">
          <section class="card">
            <h2 style="margin-top:0">Cycle time of completed cases</h2>
            @if (r.cycleHistogram.bins.length) {
              <wa-histogram [data]="r.cycleHistogram" [label]="'Observed cycle time, ' + r.cycle.count + ' completed cases'" />
            } @else { <p class="muted">No completed cases yet.</p> }
            @if (r.throughputPerDay !== null) { <p class="muted">Throughput about {{ r.throughputPerDay.toFixed(1) }} completed cases a day.</p> }
          </section>
          <section class="card">
            <h2 style="margin-top:0">Where work waits</h2>
            <table>
              <thead><tr><th>Step</th><th>Role</th><th>Done</th><th>Open</th><th>Median wait</th><th>Median work</th><th>Reassigned</th></tr></thead>
              <tbody>
                @for (n of r.nodes; track n.nodeId) {
                  <tr>
                    <td>{{ n.label }}</td><td class="muted">{{ n.role }}</td><td>{{ n.completed }}</td><td>{{ n.open }}</td>
                    <td>{{ m(n.wait.p50Ms) }}
                      <div class="bar" [class.hot]="n.wait.p50Ms === maxWait(r)"><i [style.width.%]="pct(n.wait.p50Ms, maxWait(r))"></i></div></td>
                    <td>{{ m(n.service.p50Ms) }}</td><td>{{ n.reassignments }}</td>
                  </tr>
                } @empty { <tr><td colspan="7" class="muted">No human tasks yet.</td></tr> }
              </tbody>
            </table>
          </section>
        </div>

        <div class="grid cols-2" style="margin-top:1rem">
          <section class="card">
            <h2 style="margin-top:0">Roles and versions</h2>
            <table>
              <thead><tr><th>Role</th><th>Open</th><th>Done</th><th>Mean wait</th></tr></thead>
              <tbody>@for (x of r.roles; track x.role) { <tr><td>{{ x.role }}</td><td>{{ x.open }}</td><td>{{ x.completed }}</td><td>{{ m(x.meanWaitMs) }}</td></tr> }</tbody>
            </table>
            <p class="muted">
              @for (v of r.versions; track v.version) { <span>v{{ v.version }}: {{ v.instances }} cases.&nbsp;</span> }
              @for (b of r.blockedReasons; track b.code) { <span class="pill error">{{ b.code }} x{{ b.count }}</span> }
            </p>
          </section>
          <section class="card">
            <div class="row"><h2 style="margin:0">Live activity</h2><span class="spacer"></span><span class="pill" [class.ok]="live()">{{ live() ? 'live' : 'idle' }}</span></div>
            <ul class="feed" aria-live="polite">
              @for (e of feed(); track e.seq) {
                <li><span class="muted mono">#{{ e.seq }}&nbsp;</span>{{ e.kind }}&nbsp;<b>{{ e.objectId }}</b><span class="muted">&nbsp;· {{ e.actor ?? 'timer' }}, {{ when(e.ts) }}</span></li>
              } @empty { <li class="muted">Waiting for activity...</li> }
            </ul>
          </section>
        </div>
      }

      @if (audit(); as a) {
        <section class="card" style="margin-top:1rem">
          <div class="row">
            <h2 style="margin:0">Audit</h2>
            <span class="pill" [class.ok]="a.ok" [class.error]="!a.ok">{{ a.ok ? 'every chain verifies' : 'problem found' }}</span>
          </div>
          <p class="muted">Each case's events form a hash chain, and every published version must recompile to the digest that was reviewed.</p>
          <table>
            <thead><tr><th>Process</th><th>Versions</th><th>Reviews</th><th>Recompiles</th></tr></thead>
            <tbody>
              @for (p of a.processes; track p.id) {
                <tr><td>{{ p.name }}</td><td>{{ p.versions.length }}</td><td>{{ p.reviews }}</td>
                  <td>@for (v of p.versions; track v.version) { <span class="pill" [class.ok]="v.recompiles" [class.error]="!v.recompiles">v{{ v.version }}</span> }</td></tr>
              }
            </tbody>
          </table>
          <p class="muted">{{ chainsOk(a) }} of {{ a.instances.length }} case chains verify.
            @for (i of brokenChains(a); track i.instanceId) { <span class="pill error">{{ i.instanceId }} breaks at {{ i.brokenAt }}</span> }
          </p>
        </section>
      }
    </div>
  `,
})
export class ReportsPage implements OnInit, OnDestroy {
  readonly project = input.required<string>();
  private api = inject(Api);
  readonly report = signal<ObservedReport | null>(null);
  readonly audit = signal<AuditView | null>(null);
  readonly processes = signal<ProcessInfo[]>([]);
  readonly feed = signal<ProjectEvent[]>([]);
  readonly live = signal(false);
  readonly error = signal('');
  processId = '';
  private stop: (() => void) | null = null;
  private pending: ReturnType<typeof setTimeout> | null = null;
  readonly m = minutes;

  ngOnInit(): void {
    this.api.processes(this.project()).subscribe({ next: (p) => this.processes.set(p), error: () => this.processes.set([]) });
    this.api.activity(this.project()).subscribe({ next: (r) => this.feed.set(r.events.slice(-30).reverse()), error: () => undefined });
    this.load();
    this.stop = liveActivity(this.project(), (e) => {
      this.live.set(true);
      if (e) this.feed.update((f) => [e, ...f.filter((x) => x.seq !== e.seq)].slice(0, 30));
      // Coalesce bursts of events into one reload.
      if (this.pending) clearTimeout(this.pending);
      this.pending = setTimeout(() => this.load(), 800);
    });
  }

  ngOnDestroy(): void { this.stop?.(); if (this.pending) clearTimeout(this.pending); }

  load(): void {
    this.api.observed(this.project(), this.processId).subscribe({ next: (r) => this.report.set(r), error: (e) => this.error.set(errorText(e)) });
    this.api.audit(this.project()).subscribe({ next: (a) => this.audit.set(a), error: () => this.audit.set(null) });
  }

  csv(kind: 'instances' | 'tasks'): string {
    const q = this.processId ? `?processId=${encodeURIComponent(this.processId)}` : '';
    return `/api/v1/projects/${this.project()}/reports/${kind}.csv${q}`;
  }
  when(ms: number): string { return new Date(ms).toLocaleTimeString(); }
  maxWait(r: ObservedReport): number { return Math.max(0, ...r.nodes.map((n) => n.wait.p50Ms ?? 0)); }
  pct(v: number | null, max: number): number { return v && max ? Math.round((v / max) * 100) : 0; }
  chainsOk(a: AuditView): number { return a.instances.filter((i) => i.ok).length; }
  brokenChains(a: AuditView) { return a.instances.filter((i) => !i.ok); }
}
