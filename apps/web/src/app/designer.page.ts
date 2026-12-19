import { Component, ElementRef, HostListener, OnInit, computed, inject, input, signal, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import {
  ExprSyntaxError, History, compile, formatExpr, type Diagnostic, type Edge, type GraphCommand, type LayoutBox,
  type ProcessModel, type ProcessNode, type HumanConfig, type AssignmentConfig, type DelayConfig,
} from '@wa/core';
import { Api, Validation, apiError, download } from './api.service';

type Selection = { type: 'node' | 'edge'; id: string } | null;
type SaveState = 'loading' | 'saved' | 'unsaved' | 'saving' | 'conflict' | 'error';

interface Journal { baseRev: number; at: number; model: ProcessModel }

@Component({
  selector: 'wa-designer',
  imports: [FormsModule, RouterLink],
  styles: [`
    :host { display: block; }
    .toolbar { display: flex; gap: .5rem; align-items: center; flex-wrap: wrap; margin-bottom: .6rem; }
    .state { font-size: .85em; padding: .1rem .55rem; border-radius: 999px; border: 1px solid var(--line); }
    .state.saved { border-color: var(--green); color: var(--green); }
    .state.unsaved, .state.saving { border-color: var(--amber); color: var(--amber); }
    .state.conflict, .state.error { border-color: var(--red); color: var(--red); }
    .work { display: grid; grid-template-columns: 220px 1fr 280px; gap: .6rem; height: calc(100vh - 230px); min-height: 420px; }
    .rail, .inspector { background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); padding: .6rem; overflow: auto; }
    .palette { display: grid; grid-template-columns: 1fr 1fr; gap: .3rem; }
    .palette button { font-size: .85em; padding: .3rem; }
    .outline { list-style: none; padding: 0; margin: .25rem 0; font-size: .88em; }
    .outline li { margin: .1rem 0; }
    .outline button { background: none; border: none; padding: .1rem .2rem; text-align: left; color: var(--text); width: 100%; }
    .outline button.sel { background: var(--teal-dim); }
    .outline .out { padding-left: 1rem; color: var(--muted); }
    .outline .out button { color: var(--muted); }
    .canvas { width: 100%; height: 100%; background: #171b1d; border: 1px solid var(--line); border-radius: var(--radius); touch-action: none; user-select: none; display: block; }
    .canvas.connecting { cursor: crosshair; }
    .node { cursor: grab; }
    .node .shape { fill: #2b3237; stroke: #6c7a82; stroke-width: 1.5; }
    .node.human .shape { fill: #26333a; }
    .node.assignment .shape { stroke-dasharray: 5 3; }
    .node.end .shape { stroke-width: 3.5; }
    .node.sel .shape { stroke: var(--teal); stroke-width: 2.5; }
    .node.bad .shape { stroke: var(--red); }
    .node text { fill: var(--text); font-size: 12px; pointer-events: none; }
    .node text.sub { fill: var(--muted); font-size: 10.5px; }
    .node text.glyph { font-size: 20px; font-weight: 600; fill: var(--muted); }
    .edge .line { fill: none; stroke: #7d8a91; stroke-width: 1.6; }
    .edge .hit { fill: none; stroke: transparent; stroke-width: 12; cursor: pointer; }
    .edge.sel .line { stroke: var(--teal); stroke-width: 2.4; }
    .edge.bad .line { stroke: var(--red); stroke-dasharray: 6 3; }
    .edge text { fill: var(--amber); font-size: 11px; pointer-events: none; }
    .diag { margin-top: .6rem; background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); padding: .4rem .6rem; max-height: 150px; overflow: auto; }
    .diag ul { list-style: none; margin: 0; padding: 0; }
    .diag li button { background: none; border: none; color: var(--text); text-align: left; padding: .15rem 0; width: 100%; }
    .diag .fix { color: var(--muted); font-size: .9em; }
    .kv { display: grid; grid-template-columns: auto 1fr; gap: .25rem .6rem; font-size: .9em; }
    .inspector label.field { margin: .4rem 0; }
    .hint { font-size: .85em; color: var(--muted); }
  `],
  template: `
    <div class="toolbar">
      <h1 style="margin:0">{{ model()?.title ?? 'Loading...' }}</h1>
      <span class="muted">draft rev {{ rev() }}</span>
      <span class="state" [class]="'state ' + saveState()" role="status" aria-live="polite">{{ stateText() }}</span>
      <span class="spacer"></span>
      <button (click)="undo()" [disabled]="!canUndo()" title="Ctrl+Z">Undo</button>
      <button (click)="redo()" [disabled]="!canRedo()" title="Ctrl+Y">Redo</button>
      <button class="primary" (click)="save()" [disabled]="saveState() !== 'unsaved'">Save</button>
      <button (click)="serverValidate()" [disabled]="saveState() !== 'saved'">Validate on server</button>
      <button (click)="publish()" [disabled]="saveState() !== 'saved'">Send to review</button>
      <button (click)="exportJson()">JSON</button>
      <button (click)="exportBpmn()">BPMN</button>
      <a [routerLink]="['/simulation', project(), process()]">Simulate</a>
    </div>
    @if (journalOffer(); as j) {
      <div class="banner warn">An unsaved local copy from {{ time(j.at) }} (based on revision {{ j.baseRev }}) was found.
        <button (click)="restoreJournal()">Restore it</button> <button (click)="dropJournal()">Discard</button></div>
    }
    @if (conflict(); as c) {
      <div class="banner err" role="alert">Revision {{ c.currentRev }} was saved by {{ c.author }} after the revision you edited. Your changes are not lost.
        <button (click)="exportJson()">Download my version</button>
        <button (click)="reloadServer()">Load revision {{ c.currentRev }}</button></div>
    }
    @if (message(); as m) { <div class="banner" [class]="'banner ' + m.kind" role="status">{{ m.text }}</div> }

    @if (model(); as m) {
      <div class="work">
        <aside class="rail" aria-label="Palette and outline">
          <h3 style="margin-top:0">Add</h3>
          <div class="palette">
            <button (click)="add('human')">Human task</button>
            <button (click)="add('assignment')">Assignment</button>
            <button (click)="add('delay')">Delay</button>
            <button (click)="add('xorSplit')">Choice</button>
            <button (click)="add('andSplit')">Parallel</button>
          </div>
          <p class="hint">Choice and Parallel add a paired split and join. Drag nodes, drag the background to pan, scroll to zoom.</p>
          <h3>Outline</h3>
          <ul class="outline">
            @for (n of m.nodes; track n.id) {
              <li>
                <button [class.sel]="isSel('node', n.id)" (click)="select('node', n.id)">{{ n.label }} <span class="muted">({{ n.kind }})</span></button>
                @for (e of outgoing(n.id); track e.id) {
                  <div class="out"><button [class.sel]="isSel('edge', e.id)" (click)="select('edge', e.id)">&rarr; {{ labelOf(e.to) }}{{ e.isDefault ? ' (default)' : '' }}</button></div>
                }
              </li>
            }
          </ul>
        </aside>

        <svg #canvas class="canvas" [class.connecting]="connectFrom()" role="application" aria-label="Process canvas; use the outline for keyboard editing"
             (pointerdown)="bgDown($event)" (pointermove)="pointerMove($event)" (pointerup)="pointerUp($event)" (wheel)="wheel($event)">
          <defs>
            <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0,0 L10,5 L0,10 z" fill="#7d8a91" />
            </marker>
            <pattern id="grid" width="24" height="24" patternUnits="userSpaceOnUse">
              <path d="M24 0 L0 0 0 24" fill="none" stroke="#22282b" stroke-width="1" />
            </pattern>
          </defs>
          <rect width="100%" height="100%" fill="url(#grid)" />
          <g [attr.transform]="transform()">
            @for (p of edgePaths(); track p.id) {
              <g class="edge" [class.sel]="isSel('edge', p.id)" [class.bad]="problems().has(p.id)">
                <path class="hit" [attr.d]="p.d" (pointerdown)="edgeDown($event, p.id)" />
                <path class="line" [attr.d]="p.d" marker-end="url(#arrow)" />
                @if (p.label) { <text [attr.x]="p.lx" [attr.y]="p.ly">{{ p.label }}</text> }
              </g>
            }
            @for (n of m.nodes; track n.id) {
              @if (box(n.id); as b) {
                <g class="node" [class]="'node ' + n.kind" [class.sel]="isSel('node', n.id)" [class.bad]="problems().has(n.id)"
                   [attr.transform]="'translate(' + b.x + ' ' + b.y + ')'" (pointerdown)="nodeDown($event, n.id)">
                  @switch (n.kind) {
                    @case ('start') { <circle class="shape" [attr.cx]="b.width / 2" [attr.cy]="b.height / 2" [attr.r]="b.width / 2" /> }
                    @case ('end') { <circle class="shape" [attr.cx]="b.width / 2" [attr.cy]="b.height / 2" [attr.r]="b.width / 2 - 1" /> }
                    @default {
                      @if (isGate(n)) {
                        <polygon class="shape" [attr.points]="diamond(b)" />
                        <text class="glyph" [attr.x]="b.width / 2" [attr.y]="b.height / 2 + 7" text-anchor="middle">{{ n.kind.startsWith('xor') ? 'X' : '+' }}</text>
                      } @else {
                        <rect class="shape" [attr.width]="b.width" [attr.height]="b.height" rx="8" />
                        <text [attr.x]="10" y="22">{{ short(n.label, 18) }}</text>
                        <text class="sub" [attr.x]="10" y="40">{{ subtitle(n) }}</text>
                      }
                    }
                  }
                  @if (isGate(n) || n.kind === 'start' || n.kind === 'end') {
                    <text class="sub" [attr.x]="b.width / 2" [attr.y]="b.height + 14" text-anchor="middle">{{ short(n.label, 22) }}</text>
                  }
                </g>
              }
            }
          </g>
        </svg>

        <aside class="inspector" aria-label="Inspector">
          @if (selectedNode(); as n) {
            <h3 style="margin-top:0">{{ n.kind }} <span class="muted mono">{{ n.id }}</span></h3>
            <label class="field">Label <input [ngModel]="n.label" (change)="run({ type: 'setLabel', id: n.id, label: $any($event.target).value })" /></label>
            @if (n.kind === 'human') {
              <label class="field">Role that can claim it <input [ngModel]="humanOf(n).role" (change)="run({ type: 'setRole', id: n.id, role: $any($event.target).value })" /></label>
              <div class="hint">Form writes: {{ fieldsText(n) || 'nothing' }}</div>
            }
            @if (n.kind === 'delay') {
              <label class="field">Wait (seconds) <input type="number" min="1" [ngModel]="delayOf(n).durationMs / 1000" (change)="run({ type: 'setDelay', id: n.id, durationMs: +$any($event.target).value * 1000 })" /></label>
            }
            @if (n.kind === 'assignment') {
              <div class="hint">@for (a of assignOf(n).assign; track a.target) { <div class="mono">{{ a.target }} := {{ fmt(a.expr) }}</div> }</div>
            }
            @if (n.pairId) { <div class="hint">Paired with <button (click)="select('node', n.pairId)">{{ labelOf(n.pairId) }}</button></div> }
            <div class="row" style="margin-top:.6rem">
              @if (n.kind !== 'end') { <button (click)="startConnect(n.id)">{{ connectFrom() === n.id ? 'Click a target...' : 'Connect from here' }}</button> }
              @if (n.kind !== 'start' && n.kind !== 'end') { <button class="danger" (click)="run({ type: 'deleteNode', id: n.id })">Delete</button> }
            </div>
          } @else if (selectedEdge(); as e) {
            <h3 style="margin-top:0">Edge <span class="muted mono">{{ e.id }}</span></h3>
            <div class="kv"><span class="muted">From</span><span>{{ labelOf(e.from) }}</span>
              <span class="muted">To</span>
              <select [ngModel]="e.to" (ngModelChange)="run({ type: 'retarget', id: e.id, to: $event })" aria-label="Edge target">
                @for (n of m.nodes; track n.id) { <option [value]="n.id">{{ n.label }}</option> }
              </select></div>
            @if (kindOf(e.from) === 'xorSplit') {
              @if (e.isDefault) {
                <p class="hint">Default route: taken when no guard is true.</p>
              } @else {
                <label class="field">Guard <input class="mono" [(ngModel)]="guardText" placeholder='amount <= 5000' /></label>
                <label class="field">Priority (lower first) <input type="number" [(ngModel)]="guardPriority" /></label>
                <div class="row"><button (click)="applyGuard(e.id)">Apply guard</button><button (click)="run({ type: 'setDefault', id: e.id })">Make default</button></div>
                @if (guardError()) { <div class="banner err">{{ guardError() }}</div> }
              }
            }
            <div class="row" style="margin-top:.6rem"><button class="danger" (click)="run({ type: 'deleteEdge', id: e.id })">Delete edge</button></div>
          } @else {
            <h3 style="margin-top:0">Process</h3>
            <div class="kv">
              <span class="muted">Nodes</span><span>{{ m.nodes.length }}</span>
              <span class="muted">Edges</span><span>{{ m.edges.length }}</span>
              <span class="muted">Compiles</span><span>{{ compiled()?.ok ? 'yes' : 'no' }}</span>
              <span class="muted">Semantic</span><span class="mono">{{ (compiled()?.semanticHash ?? '').slice(7, 23) }}</span>
              <span class="muted">Layout</span><span class="mono">{{ (compiled()?.presentationHash ?? '').slice(7, 23) }}</span>
            </div>
            <h3>Variables</h3>
            <table><tbody>
              @for (v of m.variables; track v.name) {
                <tr><td class="mono">{{ v.name }}</td><td>{{ v.type }}{{ v.values ? ' (' + v.values.join(', ') + ')' : '' }}</td><td>{{ v.input ? 'input' : '' }}</td></tr>
              }
            </tbody></table>
            <p class="hint">Keyboard: pick a node in the outline, arrows move it, Delete removes it, Ctrl+Z / Ctrl+Y undo and redo.</p>
          }
        </aside>
      </div>

      <section class="diag" aria-label="Diagnostics">
        <div class="row"><b>Diagnostics</b><span class="muted">checked in your browser as you edit; the server repeats every check</span>
          <span class="spacer"></span>
          @if (diagnostics().length === 0) { <span class="pill ok">no problems</span> }
        </div>
        <ul>
          @for (d of diagnostics(); track $index) {
            <li><button (click)="jump(d)"><span class="pill" [class]="'pill ' + d.severity">{{ d.severity }}</span>
              <span class="mono">{{ d.code }}</span> {{ d.message }} <span class="fix">{{ d.remediation }}</span></button></li>
          }
        </ul>
      </section>
    }
  `,
})
export class DesignerPage implements OnInit {
  readonly project = input.required<string>();
  readonly process = input.required<string>();
  private api = inject(Api);
  private router = inject(Router);
  private canvas = viewChild<ElementRef<SVGSVGElement>>('canvas');

  private history: History | null = null;
  readonly model = signal<ProcessModel | null>(null);
  readonly rev = signal(0);
  readonly saveState = signal<SaveState>('loading');
  readonly conflict = signal<{ currentRev: number; author: string } | null>(null);
  readonly message = signal<{ kind: 'ok' | 'warn' | 'err'; text: string } | null>(null);
  readonly journalOffer = signal<Journal | null>(null);
  readonly selected = signal<Selection>(null);
  readonly connectFrom = signal<string | null>(null);
  readonly drag = signal<{ id: string; x: number; y: number } | null>(null);
  readonly view = signal({ x: 20, y: 60, k: 0.85 });
  readonly canUndo = signal(false);
  readonly canRedo = signal(false);
  readonly guardError = signal<string | null>(null);
  guardText = '';
  guardPriority = 1;

  readonly compiled = computed(() => { const m = this.model(); return m ? compile(m) : null; });
  readonly diagnostics = computed<Diagnostic[]>(() => this.compiled()?.diagnostics ?? []);
  readonly problems = computed(() => new Set(this.diagnostics().filter((d) => d.severity === 'error').flatMap((d) => [d.nodeId, d.edgeId]).filter((x): x is string => !!x)));
  readonly boxes = computed(() => {
    const m = this.model();
    const map = new Map<string, LayoutBox>();
    if (!m) return map;
    for (const l of m.layout) map.set(l.nodeId, l);
    const d = this.drag();
    if (d && map.has(d.id)) map.set(d.id, { ...map.get(d.id)!, x: d.x, y: d.y });
    return map;
  });
  readonly edgePaths = computed(() => {
    const m = this.model();
    if (!m) return [];
    const boxes = this.boxes();
    return m.edges.flatMap((e) => {
      const a = boxes.get(e.from), b = boxes.get(e.to);
      if (!a || !b) return [];
      const x1 = a.x + a.width, y1 = a.y + a.height / 2, x2 = b.x, y2 = b.y + b.height / 2;
      let d: string, lx: number, ly: number;
      if (x2 > x1 + 16) {
        const mx = Math.round((x1 + x2) / 2);
        d = `M${x1} ${y1} H${mx} V${y2} H${x2}`;
        lx = mx + 4; ly = y2 - 6;
      } else {
        const low = Math.max(a.y + a.height, b.y + b.height) + 28;
        d = `M${x1} ${y1} H${x1 + 16} V${low} H${x2 - 16} V${y2} H${x2}`;
        lx = x2 - 12; ly = low - 6;
      }
      const label = e.condition ? formatExpr(e.condition) : e.isDefault ? 'default' : '';
      return [{ id: e.id, d, lx, ly, label: this.short(label, 28) }];
    });
  });
  readonly selectedNode = computed(() => { const s = this.selected(); return s?.type === 'node' ? this.model()?.nodes.find((n) => n.id === s.id) ?? null : null; });
  readonly selectedEdge = computed(() => { const s = this.selected(); return s?.type === 'edge' ? this.model()?.edges.find((e) => e.id === s.id) ?? null : null; });
  readonly transform = computed(() => { const v = this.view(); return `translate(${v.x} ${v.y}) scale(${v.k})`; });

  private gesture: { kind: 'node'; id: string; startX: number; startY: number; ox: number; oy: number; moved: boolean } | { kind: 'pan'; startX: number; startY: number; vx: number; vy: number } | null = null;
  private frame = 0;

  ngOnInit(): void { this.load(); }

  private journalKey(): string { return `workflowarchitect.journal.${this.project()}.${this.process()}`; }

  load(): void {
    this.saveState.set('loading');
    this.api.draft(this.project(), this.process()).subscribe({
      next: (d) => {
        this.history = new History(d.model);
        this.model.set(d.model);
        this.rev.set(d.rev);
        this.saveState.set('saved');
        this.conflict.set(null);
        this.syncUndo();
        const raw = localStorage.getItem(this.journalKey());
        if (raw) {
          const j = JSON.parse(raw) as Journal;
          if (JSON.stringify(j.model) !== JSON.stringify(d.model)) this.journalOffer.set(j);
          else localStorage.removeItem(this.journalKey());
        }
      },
      error: (e) => { this.saveState.set('error'); this.message.set({ kind: 'err', text: apiError(e).message }); },
    });
  }

  stateText(): string {
    return { loading: 'loading', saved: 'saved on server', unsaved: 'unsaved changes (kept locally)', saving: 'saving...', conflict: 'conflict', error: 'error' }[this.saveState()];
  }

  // ------------------------------------------------------------ commands
  run(cmd: GraphCommand): void {
    if (!this.history) return;
    try {
      this.commit(this.history.apply(cmd));
      if (cmd.type === 'deleteNode' || cmd.type === 'deleteEdge') this.selected.set(null);
      this.guardError.set(null);
    } catch (e) {
      if (e instanceof ExprSyntaxError) this.guardError.set(`${e.message} (at character ${e.position + 1})`);
      else this.message.set({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
    }
  }

  private commit(model: ProcessModel): void {
    this.model.set(model);
    this.syncUndo();
    if (this.saveState() !== 'conflict') this.saveState.set('unsaved');
    const j: Journal = { baseRev: this.rev(), at: Date.now(), model };
    localStorage.setItem(this.journalKey(), JSON.stringify(j));
  }

  private syncUndo(): void {
    this.canUndo.set(!!this.history?.canUndo);
    this.canRedo.set(!!this.history?.canRedo);
  }

  undo(): void { if (this.history?.canUndo) this.commit(this.history.undo()); }
  redo(): void { if (this.history?.canRedo) this.commit(this.history.redo()); }

  add(kind: 'human' | 'assignment' | 'delay' | 'xorSplit' | 'andSplit'): void {
    const v = this.view();
    const el = this.canvas()?.nativeElement.getBoundingClientRect();
    const cx = ((el?.width ?? 800) / 2 - v.x) / v.k, cy = ((el?.height ?? 400) / 2 - v.y) / v.k;
    this.run({ type: 'addNode', kind, x: Math.round(cx), y: Math.round(cy) });
    const m = this.model()!;
    const added = [...m.nodes].reverse().find((n) => n.kind === kind);
    if (added) this.select('node', added.id);
  }

  applyGuard(edgeId: string): void { this.run({ type: 'setGuard', id: edgeId, text: this.guardText, priority: this.guardPriority }); }

  startConnect(id: string): void { this.connectFrom.set(this.connectFrom() === id ? null : id); }

  select(type: 'node' | 'edge', id: string): void {
    this.selected.set({ type, id });
    if (type === 'edge') {
      const e = this.model()?.edges.find((x) => x.id === id);
      this.guardText = e?.condition ? formatExpr(e.condition) : '';
      this.guardPriority = e?.priority ?? 1;
      this.guardError.set(null);
    }
  }

  jump(d: Diagnostic): void {
    if (d.edgeId) this.select('edge', d.edgeId);
    else if (d.nodeId) this.select('node', d.nodeId);
  }

  // ------------------------------------------------------------ persistence
  save(): void {
    const m = this.model();
    if (!m) return;
    this.saveState.set('saving');
    this.api.saveDraft(this.project(), this.process(), this.rev(), m).subscribe({
      next: (r) => {
        this.rev.set(r.rev);
        this.saveState.set('saved');
        localStorage.removeItem(this.journalKey());
        this.message.set({ kind: 'ok', text: `Saved as revision ${r.rev}.` });
      },
      error: (e) => {
        const err = apiError(e);
        if (err.code === 'stale_draft') {
          const d = (err.details[0] ?? {}) as { currentRev: number; author: string };
          this.conflict.set({ currentRev: d.currentRev, author: d.author });
          this.saveState.set('conflict');
        } else {
          this.saveState.set('unsaved');
          this.message.set({ kind: 'err', text: err.message });
        }
      },
    });
  }

  reloadServer(): void { localStorage.removeItem(this.journalKey()); this.journalOffer.set(null); this.load(); }

  restoreJournal(): void {
    const j = this.journalOffer();
    if (!j || !this.history) return;
    this.journalOffer.set(null);
    this.history.reset(j.model);
    this.commit(j.model);
    if (j.baseRev !== this.rev()) {
      // Keep the base revision, so saving shows the conflict instead of overwriting newer work.
      this.message.set({ kind: 'warn', text: `This copy was based on revision ${j.baseRev}; saving will show the conflict so nothing is overwritten.` });
      this.rev.set(j.baseRev);
    }
  }

  dropJournal(): void { localStorage.removeItem(this.journalKey()); this.journalOffer.set(null); }

  serverValidate(then?: (v: Validation) => void): void {
    this.api.validate(this.project(), this.process()).subscribe({
      next: (v) => {
        const errors = v.diagnostics.filter((d) => d.severity === 'error').length;
        this.message.set(v.ok
          ? { kind: 'ok', text: `Server compiler accepted revision ${v.draftRev}. Digest ${v.semanticHash?.slice(7, 23)}.` }
          : { kind: 'err', text: `Server compiler rejected revision ${v.draftRev} with ${errors} errors (listed below).` });
        then?.(v);
      },
      error: (e) => this.message.set({ kind: 'err', text: apiError(e).message }),
    });
  }

  /** Publishing needs a second person (plan C09): validate here, then open the review screen. */
  publish(): void {
    this.serverValidate((v) => {
      if (!v.ok || !v.semanticHash) return;
      void this.router.navigate(['/review', this.project(), this.process()]);
    });
  }

  exportJson(): void { const m = this.model(); if (m) download(`${m.id}.json`, JSON.stringify(m, null, 2), 'application/json'); }
  exportBpmn(): void {
    this.api.exportBpmn(this.project(), this.process()).subscribe({
      next: (xml) => download(`${this.model()?.id ?? 'process'}.bpmn`, xml, 'application/xml'),
      error: (e) => this.message.set({ kind: 'err', text: apiError(e).message }),
    });
  }

  // ------------------------------------------------------------ canvas interaction
  private world(ev: PointerEvent | WheelEvent): { sx: number; sy: number; wx: number; wy: number } {
    const r = this.canvas()!.nativeElement.getBoundingClientRect();
    const v = this.view();
    const sx = ev.clientX - r.left, sy = ev.clientY - r.top;
    return { sx, sy, wx: (sx - v.x) / v.k, wy: (sy - v.y) / v.k };
  }

  nodeDown(ev: PointerEvent, id: string): void {
    ev.stopPropagation();
    const from = this.connectFrom();
    if (from) {
      this.connectFrom.set(null);
      if (from !== id) this.run({ type: 'connect', from, to: id });
      return;
    }
    this.select('node', id);
    const b = this.boxes().get(id);
    if (!b) return;
    const p = this.world(ev);
    this.gesture = { kind: 'node', id, startX: p.wx, startY: p.wy, ox: b.x, oy: b.y, moved: false };
    this.canvas()!.nativeElement.setPointerCapture(ev.pointerId);
  }

  edgeDown(ev: PointerEvent, id: string): void {
    ev.stopPropagation();
    this.select('edge', id);
  }

  bgDown(ev: PointerEvent): void {
    this.selected.set(null);
    this.connectFrom.set(null);
    const v = this.view();
    this.gesture = { kind: 'pan', startX: ev.clientX, startY: ev.clientY, vx: v.x, vy: v.y };
    this.canvas()!.nativeElement.setPointerCapture(ev.pointerId);
  }

  pointerMove(ev: PointerEvent): void {
    const g = this.gesture;
    if (!g) return;
    // Coalesce pointer moves to one update per animation frame.
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => {
      if (g.kind === 'pan') {
        this.view.update((v) => ({ ...v, x: g.vx + ev.clientX - g.startX, y: g.vy + ev.clientY - g.startY }));
      } else {
        const p = this.world(ev);
        const x = Math.round(g.ox + p.wx - g.startX), y = Math.round(g.oy + p.wy - g.startY);
        if (Math.abs(x - g.ox) + Math.abs(y - g.oy) > 2) g.moved = true;
        this.drag.set({ id: g.id, x, y });
      }
    });
  }

  pointerUp(ev: PointerEvent): void {
    cancelAnimationFrame(this.frame);
    const g = this.gesture;
    this.gesture = null;
    this.canvas()?.nativeElement.releasePointerCapture?.(ev.pointerId);
    const d = this.drag();
    this.drag.set(null);
    if (g?.kind === 'node' && g.moved && d) this.run({ type: 'moveNode', id: d.id, x: d.x, y: d.y });
  }

  wheel(ev: WheelEvent): void {
    ev.preventDefault();
    const p = this.world(ev);
    this.view.update((v) => {
      const k = Math.min(2.5, Math.max(0.25, v.k * (ev.deltaY < 0 ? 1.1 : 1 / 1.1)));
      return { k, x: p.sx - p.wx * k, y: p.sy - p.wy * k }; // keep the point under the cursor still
    });
  }

  @HostListener('document:keydown', ['$event'])
  key(ev: KeyboardEvent): void {
    const tag = (ev.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    const ctrl = ev.ctrlKey || ev.metaKey;
    if (ctrl && ev.key.toLowerCase() === 'z') { ev.preventDefault(); if (ev.shiftKey) this.redo(); else this.undo(); return; }
    if (ctrl && ev.key.toLowerCase() === 'y') { ev.preventDefault(); this.redo(); return; }
    if (ctrl && ev.key.toLowerCase() === 's') { ev.preventDefault(); if (this.saveState() === 'unsaved') this.save(); return; }
    const s = this.selected();
    if (!s) return;
    if (ev.key === 'Delete' || ev.key === 'Backspace') {
      ev.preventDefault();
      this.run(s.type === 'node' ? { type: 'deleteNode', id: s.id } : { type: 'deleteEdge', id: s.id });
      return;
    }
    const step: Record<string, [number, number]> = { ArrowLeft: [-10, 0], ArrowRight: [10, 0], ArrowUp: [0, -10], ArrowDown: [0, 10] };
    if (s.type === 'node' && step[ev.key]) {
      ev.preventDefault();
      const b = this.boxes().get(s.id);
      if (b) this.run({ type: 'moveNode', id: s.id, x: b.x + step[ev.key][0], y: b.y + step[ev.key][1] });
    }
  }

  // ------------------------------------------------------------ view helpers
  isSel(type: 'node' | 'edge', id: string): boolean { const s = this.selected(); return !!s && s.type === type && s.id === id; }
  box(id: string): LayoutBox | undefined { return this.boxes().get(id); }
  isGate(n: ProcessNode): boolean { return n.kind.endsWith('Split') || n.kind.endsWith('Join'); }
  diamond(b: LayoutBox): string { const w = b.width, h = b.height; return `${w / 2},0 ${w},${h / 2} ${w / 2},${h} 0,${h / 2}`; }
  short(text: string, n: number): string { return text.length > n ? text.slice(0, n - 1) + '\u2026' : text; }
  outgoing(id: string): Edge[] { return this.model()?.edges.filter((e) => e.from === id) ?? []; }
  labelOf(id: string): string { return this.model()?.nodes.find((n) => n.id === id)?.label ?? id; }
  kindOf(id: string): string { return this.model()?.nodes.find((n) => n.id === id)?.kind ?? ''; }
  humanOf(n: ProcessNode): HumanConfig { return (n.config ?? { role: '', form: { fields: [] } }) as HumanConfig; }
  delayOf(n: ProcessNode): DelayConfig { return (n.config ?? { durationMs: 0 }) as DelayConfig; }
  assignOf(n: ProcessNode): AssignmentConfig { return (n.config ?? { assign: [] }) as AssignmentConfig; }
  fieldsText(n: ProcessNode): string { return this.humanOf(n).form.fields.map((f) => f.variable + (f.required ? '' : '?')).join(', '); }
  fmt(e: AssignmentConfig['assign'][number]['expr']): string { return formatExpr(e); }
  time(t: number): string { return new Date(t).toLocaleString(); }
  subtitle(n: ProcessNode): string {
    if (n.kind === 'human') return `role: ${this.humanOf(n).role}`;
    if (n.kind === 'delay') return `wait ${Math.round(this.delayOf(n).durationMs / 1000)} s`;
    if (n.kind === 'assignment') return this.short(this.assignOf(n).assign.map((a) => a.target).join(', '), 20);
    return '';
  }
}
