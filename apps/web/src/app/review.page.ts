import { Component, computed, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { Api, Change, ReviewScreen, VersionInfo, errorText, session } from './api.service';

/**
 * Review and publish (plan C09). The reviewer sees exactly what changed in behaviour since the
 * latest version, separate from layout edits, approves the digest they saw, and publishes it.
 * The server enforces every rule shown here; this page only explains them.
 */
@Component({
  selector: 'wa-review',
  imports: [FormsModule, RouterLink],
  template: `
    <div class="page">
      <div class="row">
        <h1>Review {{ r()?.name ?? process() }}</h1>
        <span class="spacer"></span>
        <a [routerLink]="['/designer', project(), process()]">Back to designer</a>
        <button (click)="load()">Refresh</button>
      </div>
      @if (message(); as m) { <div [class]="'banner ' + m.kind" role="status">{{ m.text }}</div> }

      @if (r(); as r) {
        <div class="grid cols-4">
          <div class="card stat"><b>rev {{ r.draftRev }}</b><span>draft by {{ r.author }}</span></div>
          <div class="card stat"><b>{{ r.against ? 'v' + r.against.version : 'none' }}</b><span>latest published version</span></div>
          <div class="card stat"><b>{{ r.diff.counts.semantic }}</b><span>behaviour changes</span></div>
          <div class="card stat"><b>{{ r.diff.counts.presentation }}</b><span>layout and label changes</span></div>
        </div>

        <section class="card" style="margin-top:1rem">
          <div class="row">
            <h2 style="margin:0">Compiler</h2>
            <span class="pill" [class.ok]="r.compile.ok" [class.error]="!r.compile.ok">{{ r.compile.ok ? 'compiles' : 'rejected' }}</span>
          </div>
          <p class="digest">behaviour digest {{ r.compile.semanticHash ?? 'none' }}<br />layout digest {{ r.compile.presentationHash ?? 'none' }}</p>
          @for (d of r.compile.diagnostics; track $index) {
            <div class="row"><span class="pill" [class]="'pill ' + d.severity">{{ d.severity }}</span><span class="mono">{{ d.code }}</span><span>{{ d.message }}</span></div>
          }
        </section>

        <section class="card" style="margin-top:1rem">
          <h2 style="margin:0">What changed {{ r.against ? 'since v' + r.against.version : 'in the first version' }}</h2>
          <div class="tabs" role="tablist">
            <button role="tab" [class.on]="tab() === 'semantic'" [attr.aria-selected]="tab() === 'semantic'" (click)="tab.set('semantic')">Behaviour ({{ semantic().length }})</button>
            <button role="tab" [class.on]="tab() === 'presentation'" [attr.aria-selected]="tab() === 'presentation'" (click)="tab.set('presentation')">Layout and labels ({{ presentation().length }})</button>
          </div>
          @for (c of (tab() === 'semantic' ? semantic() : presentation()); track c.kind + c.id + $index) {
            <div class="change">
              <span class="k mono">{{ c.kind }}</span>
              <span>{{ c.message }}
                @if (c.before !== undefined || c.after !== undefined) {
                  <br /><del>{{ c.before ?? '' }}</del>&nbsp;→&nbsp;<ins>{{ c.after ?? '' }}</ins>
                }
              </span>
            </div>
          } @empty {
            <p class="muted">No {{ tab() === 'semantic' ? 'behaviour' : 'layout' }} changes.</p>
          }
        </section>

        <div class="grid cols-2" style="margin-top:1rem">
          <section class="card">
            <h2 style="margin-top:0">Decision</h2>
            @if (r.blockers.length) {
              <ul class="banner warn">
                @for (b of r.blockers; track b) { <li>{{ b }}</li> }
              </ul>
            } @else {
              <p class="banner ok">Ready to publish as version {{ (r.against?.version ?? 0) + 1 }}.</p>
            }
            @if (r.author !== me()) {
              <label class="field">Comment (required when asking for changes)
                <textarea rows="3" [(ngModel)]="comment" maxlength="1000"></textarea>
              </label>
              <div class="row" style="margin-top:.5rem">
                <button (click)="decide('changes_requested')" [disabled]="busy() || !comment.trim() || !r.compile.semanticHash">Request changes</button>
                <button (click)="decide('approved')" [disabled]="busy() || !r.compile.ok">Approve</button>
                <span class="spacer"></span>
                <button class="primary" (click)="publish()" [disabled]="busy() || !r.canPublish">Publish v{{ (r.against?.version ?? 0) + 1 }}</button>
              </div>
            } @else {
              <p class="muted">You saved this revision. Ask a reviewer or an admin to review and publish it.</p>
            }
          </section>
          <section class="card">
            <h2 style="margin-top:0">History</h2>
            <h3>Reviews of this revision</h3>
            <ul class="feed">
              @for (x of r.reviews; track x.at) {
                <li><span class="pill" [class.ok]="x.decision === 'approved'" [class.warning]="x.decision !== 'approved'">{{ x.decision === 'approved' ? 'approved' : 'changes' }}</span>
                  &nbsp;{{ x.reviewer }}<span class="muted">&nbsp;· {{ when(x.at) }}</span>@if (x.comment) { <span>: {{ x.comment }}</span> }</li>
              } @empty { <li class="muted">No reviews yet.</li> }
            </ul>
            <h3>Published versions</h3>
            <ul class="feed">
              @for (v of versions(); track v.version) {
                <li><b>v{{ v.version }}</b> by {{ v.publishedBy }}<span class="muted">&nbsp;· {{ when(v.publishedAt) }}&nbsp;</span><span class="digest">{{ v.semanticHash.slice(0, 19) }}</span></li>
              } @empty { <li class="muted">Not published yet.</li> }
            </ul>
          </section>
        </div>
      } @else if (!message()) {
        <p class="muted">Loading the review...</p>
      }
    </div>
  `,
})
export class ReviewPage {
  readonly project = input.required<string>();
  readonly process = input.required<string>();
  private api = inject(Api);
  readonly r = signal<ReviewScreen | null>(null);
  readonly versions = signal<VersionInfo[]>([]);
  readonly message = signal<{ kind: string; text: string } | null>(null);
  readonly busy = signal(false);
  readonly tab = signal<'semantic' | 'presentation'>('semantic');
  readonly me = computed(() => session()?.user.id ?? '');
  readonly semantic = computed<Change[]>(() => this.r()?.diff.changes.filter((c) => c.area === 'semantic') ?? []);
  readonly presentation = computed<Change[]>(() => this.r()?.diff.changes.filter((c) => c.area === 'presentation') ?? []);
  comment = '';

  ngOnInit(): void { this.load(); }

  when(ms: number): string { return new Date(ms).toLocaleString(); }

  load(): void {
    this.api.review(this.project(), this.process()).subscribe({ next: (r) => this.r.set(r), error: (e) => this.message.set({ kind: 'err', text: errorText(e) }) });
    this.api.versions(this.project(), this.process()).subscribe({ next: (v) => this.versions.set([...v].reverse()), error: () => this.versions.set([]) });
  }

  decide(decision: 'approved' | 'changes_requested'): void {
    const r = this.r();
    if (!r?.compile.semanticHash) return;
    this.busy.set(true);
    this.api.submitReview(this.project(), this.process(), r.draftRev, r.compile.semanticHash, decision, this.comment.trim()).subscribe({
      next: () => { this.busy.set(false); this.comment = ''; this.message.set({ kind: 'ok', text: decision === 'approved' ? 'Approved this revision.' : 'Asked for changes. Publishing stays blocked until the draft changes.' }); this.load(); },
      error: (e) => { this.busy.set(false); this.message.set({ kind: 'err', text: errorText(e) }); this.load(); },
    });
  }

  publish(): void {
    const r = this.r();
    if (!r?.compile.semanticHash) return;
    this.busy.set(true);
    this.api.publish(this.project(), this.process(), r.draftRev, r.compile.semanticHash).subscribe({
      next: (v) => { this.busy.set(false); this.message.set({ kind: 'ok', text: `Published version ${v.version}. New cases start on it; running cases stay on their own version.` }); this.load(); },
      error: (e) => { this.busy.set(false); this.message.set({ kind: 'err', text: errorText(e) }); this.load(); },
    });
  }
}
