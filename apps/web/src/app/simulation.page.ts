import { Component, OnInit, computed, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { compile, defaultScenarioFor, type Comparison, type Scenario } from '@wa/core';
import { Api, Histogram, ScenarioRecord, SimRun, apiError, minutes } from './api.service';
import { HistogramChart } from './histogram.chart';

interface Form {
  name: string;
  seed: number;
  replications: number;
  arrivals: number;
  minGapMin: number;
  maxGapMin: number;
  horizonDays: number;
  capacities: { role: string; servers: number }[];
}

@Component({
  selector: 'wa-simulation',
  imports: [FormsModule, RouterLink, HistogramChart],
  styles: [`
    .scen { display: grid; grid-template-columns: 1fr 1fr; gap: .8rem; }
    .grid4 { display: grid; grid-template-columns: repeat(4, 1fr); gap: .4rem; }
    .bar { height: 10px; background: #2a3135; border-radius: 5px; overflow: hidden; min-width: 80px; }
    .bar > span { display: block; height: 100%; background: var(--teal); }
    .bar.hot > span { background: var(--amber); }
    .metric { font-size: 1.4em; font-weight: 600; }
    .better { color: var(--green); } .worse { color: var(--red); }
  `],
  template: `
    <div class="row"><h1>Simulation</h1><span class="spacer"></span><a [routerLink]="['/designer', project(), process()]">Back to designer</a></div>
    <div class="banner warn">A scenario estimate, not a prediction. It models role queues, service times and routing weights only; your real cases will differ.</div>
    @if (error()) { <div class="banner err" role="alert">{{ error() }}</div> }

    <div class="scen">
      @for (side of sides; track side) {
        @if (forms()[side]; as f) {
          <section class="card">
            <div class="row"><h2 style="margin:0">Scenario {{ side }}</h2><span class="spacer"></span>
              <select [ngModel]="''" (ngModelChange)="loadSaved(side, $event)" [attr.aria-label]="'Load a saved scenario into ' + side">
                <option value="">Load saved...</option>
                @for (x of saved(); track x.id) { <option [value]="x.id">{{ x.name }}</option> }
              </select>
            </div>
            <label class="field">Name <input [(ngModel)]="f.name" maxlength="80" /></label>
            <div class="grid4">
              <label class="field">Seed <input type="number" [(ngModel)]="f.seed" /></label>
              <label class="field">Replications <input type="number" min="1" max="20" [(ngModel)]="f.replications" /></label>
              <label class="field">Cases <input type="number" min="1" max="10000" [(ngModel)]="f.arrivals" /></label>
              <label class="field">Horizon (days) <input type="number" min="1" [(ngModel)]="f.horizonDays" /></label>
              <label class="field">Gap from (min) <input type="number" min="0" [(ngModel)]="f.minGapMin" /></label>
              <label class="field">Gap to (min) <input type="number" min="0" [(ngModel)]="f.maxGapMin" /></label>
            </div>
            <h3>People per role</h3>
            <div class="grid4">
              @for (c of f.capacities; track c.role) {
                <label class="field">{{ c.role }} <input type="number" min="1" [(ngModel)]="c.servers" /></label>
              }
            </div>
            <div class="row"><button class="primary" (click)="run(side)" [disabled]="busy()">Run {{ side }}</button>
              <button (click)="save(side)" [disabled]="busy() || !f.name.trim()">Save scenario</button>
              @if (runs()[side]; as r) { <span class="muted">{{ r.id }} on {{ r.source }}</span> }</div>

            @if (runs()[side]; as r) {
              <div class="grid4" style="margin-top:.6rem">
                <div><div class="muted">Completed</div><div class="metric">{{ r.result.summary.completed }}</div></div>
                <div><div class="muted">Unfinished</div><div class="metric">{{ r.result.summary.unfinished }}</div></div>
                <div><div class="muted">Mean cycle</div><div class="metric">{{ min(r.result.summary.meanCycleMs) }}</div></div>
                <div><div class="muted">p95 cycle</div><div class="metric">{{ min(r.result.summary.p95CycleMs) }}</div></div>
              </div>
              @if (r.result.summary.bottleneck) { <p>Busiest role: <b>{{ r.result.summary.bottleneck }}</b></p> }
              @if (!r.result.complete) { <div class="banner warn">Some replications stopped early; read the figures as partial.</div> }
              @if (hist()[side]; as h) { <wa-histogram [data]="h" tone="sim" [label]="'Simulated cycle time, scenario ' + side + ', every replication'" /> }
              <table>
                <thead><tr><th>Role</th><th>People</th><th>Tasks</th><th>Mean wait</th><th>p95 wait</th><th>Utilization</th></tr></thead>
                <tbody>
                  @for (role of r.result.summary.roles; track role.role) {
                    <tr><td>{{ role.role }}</td><td>{{ role.capacity }}</td><td>{{ role.tasks }}</td>
                      <td>{{ min(role.meanWaitMs) }}</td><td>{{ min(role.p95WaitMs) }}</td>
                      <td><div class="row"><div class="bar" [class.hot]="role.utilization > 0.8"><span [style.width.%]="role.utilization * 100"></span></div>{{ pct(role.utilization) }}</div></td></tr>
                  }
                </tbody>
              </table>
            }
          </section>
        }
      }
    </div>

    @if (saved().length) {
      <section class="card" style="margin-top:.8rem">
        <h2 style="margin-top:0">Saved scenarios</h2>
        <table><thead><tr><th>Name</th><th>Seed</th><th>Cases</th><th>Saved by</th><th></th></tr></thead><tbody>
          @for (x of saved(); track x.id) {
            <tr><td>{{ x.name }}</td><td class="mono">{{ x.scenario.seed }}</td><td>{{ cases(x) }}</td><td class="muted">{{ x.createdBy }}</td>
              <td><button class="ghost" (click)="remove(x)">Delete</button></td></tr>
          }
        </tbody></table>
      </section>
    }

    @if (comparison(); as c) {
      <section class="card" style="margin-top:.8rem">
        <div class="row"><h2 style="margin:0">B compared with A</h2><span class="spacer"></span>
          @if (runs().A && runs().B) { <a class="btn" [href]="'/api/v1/projects/' + project() + '/simulations/compare.csv?left=' + runs().A!.id + '&right=' + runs().B!.id" download>Download CSV</a> }</div>
        <p class="muted">{{ c.paired ? 'Both runs share a seed, so each replication of B is compared with the same random cases in A.' : 'Different seeds: the differences mix the change with random noise.' }}</p>
        <table>
          <thead><tr><th>Metric</th><th>A</th><th>B</th><th>Mean change</th><th>Range of change</th></tr></thead>
          <tbody>
            @for (row of c.rows; track row.metric) {
              <tr><td>{{ label(row) }}</td><td>{{ show(row, row.left) }}</td><td>{{ show(row, row.right) }}</td>
                <td [class]="tone(row)">{{ show(row, row.meanDiff, true) }}</td>
                <td class="muted">{{ show(row, row.minDiff, true) }} to {{ show(row, row.maxDiff, true) }}</td></tr>
            }
          </tbody>
        </table>
      </section>
    }
  `,
})
export class SimulationPage implements OnInit {
  readonly project = input.required<string>();
  readonly process = input.required<string>();
  private api = inject(Api);
  readonly sides = ['A', 'B'] as const;
  readonly forms = signal<Record<'A' | 'B', Form | null>>({ A: null, B: null });
  readonly runs = signal<Record<'A' | 'B', SimRun | null>>({ A: null, B: null });
  readonly comparison = signal<{ paired: boolean; rows: Comparison[] } | null>(null);
  readonly error = signal<string | null>(null);
  readonly busy = signal(false);
  readonly saved = signal<ScenarioRecord[]>([]);
  readonly hist = signal<Record<'A' | 'B', Histogram | null>>({ A: null, B: null });
  private base: Scenario | null = null;
  readonly ready = computed(() => !!this.runs().A && !!this.runs().B);

  ngOnInit(): void {
    this.api.draft(this.project(), this.process()).subscribe({
      next: (d) => {
        const r = compile(d.model);
        if (!r.ir) { this.error.set('This draft has compiler errors. Fix them in the designer before simulating.'); return; }
        this.base = defaultScenarioFor(r.ir);
        const a = this.toForm(this.base);
        const b = this.toForm(this.base);
        b.name = 'One more person in the busiest role';
        const manager = b.capacities.find((c) => c.role === 'manager') ?? b.capacities[0];
        if (manager) manager.servers += 1;
        this.forms.set({ A: a, B: b });
      },
      error: (e) => this.error.set(apiError(e).message),
    });
    this.loadScenarios();
  }

  loadScenarios(): void {
    this.api.scenarios(this.project(), this.process()).subscribe({ next: (x) => this.saved.set(x), error: () => this.saved.set([]) });
  }

  loadSaved(side: 'A' | 'B', id: string): void {
    const x = this.saved().find((s) => s.id === id);
    if (!x) return;
    this.forms.update((f) => ({ ...f, [side]: this.toForm(x.scenario) }));
  }

  save(side: 'A' | 'B'): void {
    const f = this.forms()[side];
    if (!f) return;
    this.busy.set(true);
    this.api.saveScenario(this.project(), this.process(), f.name.trim(), this.toScenario(f)).subscribe({
      next: () => { this.busy.set(false); this.loadScenarios(); },
      error: (e) => { this.busy.set(false); this.error.set(apiError(e).message); },
    });
  }

  remove(x: ScenarioRecord): void {
    this.api.deleteScenario(this.project(), x.id).subscribe({ next: () => this.loadScenarios(), error: (e) => this.error.set(apiError(e).message) });
  }

  cases(x: ScenarioRecord): number {
    return x.scenario.arrivals.kind === 'interval' ? x.scenario.arrivals.count : x.scenario.arrivals.timesMs.length;
  }

  private toForm(s: Scenario): Form {
    const gap = s.arrivals.kind === 'interval' && s.arrivals.gap.kind === 'uniform' ? s.arrivals.gap : { minMs: 20 * 60_000, maxMs: 120 * 60_000 };
    return {
      name: s.name,
      seed: s.seed,
      replications: s.replications,
      arrivals: s.arrivals.kind === 'interval' ? s.arrivals.count : s.arrivals.timesMs.length,
      minGapMin: Math.round(gap.minMs / 60_000),
      maxGapMin: Math.round(gap.maxMs / 60_000),
      horizonDays: Math.round(s.horizonMs / 86_400_000),
      capacities: Object.entries(s.capacities).map(([role, servers]) => ({ role, servers })),
    };
  }

  private toScenario(f: Form): Scenario {
    const base = this.base!;
    return {
      ...base,
      name: f.name,
      seed: Math.trunc(f.seed),
      replications: Math.trunc(f.replications),
      horizonMs: Math.round(f.horizonDays * 86_400_000),
      arrivals: { kind: 'interval', count: Math.trunc(f.arrivals), gap: { kind: 'uniform', minMs: f.minGapMin * 60_000, maxMs: f.maxGapMin * 60_000 } },
      capacities: Object.fromEntries(f.capacities.map((c) => [c.role, Math.trunc(c.servers)])),
    };
  }

  run(side: 'A' | 'B'): void {
    const f = this.forms()[side];
    if (!f) return;
    this.busy.set(true);
    this.error.set(null);
    this.api.simulate(this.project(), this.process(), this.toScenario(f)).subscribe({
      next: (r) => {
        this.busy.set(false);
        this.runs.update((x) => ({ ...x, [side]: r }));
        this.api.histogram(this.project(), r.id).subscribe({ next: (h) => this.hist.update((x) => ({ ...x, [side]: h.histogram })), error: () => undefined });
        const { A, B } = this.runs();
        if (A && B) this.api.compare(this.project(), A.id, B.id).subscribe({ next: (c) => this.comparison.set(c), error: (e) => this.error.set(apiError(e).message) });
      },
      error: (e) => { this.busy.set(false); this.error.set(apiError(e).message); },
    });
  }

  min(ms: number | null): string { return minutes(ms); }
  pct(x: number): string { return `${Math.round(x * 100)}%`; }
  label(row: Comparison): string { return row.metric.replace(' (ms)', ''); }
  show(row: Comparison, v: number | null, signed = false): string {
    if (v === null) return 'n/a';
    const sign = signed && v > 0 ? '+' : '';
    if (row.metric.endsWith('(ms)')) return sign + (v < 0 ? '-' + minutes(-v) : minutes(v));
    if (row.metric.endsWith('utilization')) return `${sign}${Math.round(v * 100)}${signed ? ' pts' : '%'}`;
    return sign + (Number.isInteger(v) ? String(v) : v.toFixed(1));
  }
  tone(row: Comparison): string {
    const d = row.meanDiff;
    if (d === null || Math.abs(d) < 1e-9) return '';
    const lowerIsBetter = row.metric.includes('(ms)') || row.metric.startsWith('unfinished');
    if (row.metric.endsWith('utilization')) return '';
    return (d < 0) === lowerIsBetter ? 'better' : 'worse';
  }
}
