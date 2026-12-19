import { Component, inject, input, signal } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { Api, ImportReport, errorText } from './api.service';

const MAX_BYTES = 1_000_000;

/**
 * BPMN import (plan C08). The server parses a restricted subset with no DTDs or entities,
 * reports every element it cannot carry over, and saves nothing until a dry run is clean.
 */
@Component({
  selector: 'wa-import',
  imports: [FormsModule],
  template: `
    <div class="page">
      <h1>Import BPMN</h1>
      <p class="muted">Bring in a BPMN 2.0 file from another modeller. Supported: start and end events, user tasks, tasks marked as an assignment or a delay with WorkflowArchitect metadata, exclusive and parallel gateways, and lanes. Anything else is reported, never guessed.</p>
      @if (error()) { <div class="banner err" role="alert">{{ error() }}</div> }
      <div class="grid cols-2">
        <section class="card">
          <label class="field">BPMN file
            <input type="file" accept=".bpmn,.xml,application/xml,text/xml" (change)="pick($event)" />
          </label>
          <label class="field" style="margin-top:.5rem">Or paste the XML
            <textarea class="xml" [ngModel]="xml()" (ngModelChange)="xml.set($event); report.set(null)" spellcheck="false"></textarea>
          </label>
          <label class="field">Process name (optional)
            <input [(ngModel)]="name" maxlength="80" placeholder="Taken from the file when empty" />
          </label>
          <label class="row" style="margin-top:.5rem">
            <input type="checkbox" [(ngModel)]="mapConditions" (ngModelChange)="report.set(null)" />
            Translate simple condition text like <span class="mono">amount &gt; 1000</span> into guards
          </label>
          <div class="row" style="margin-top:.75rem">
            <button (click)="run(true)" [disabled]="!xml() || busy()">Check (dry run)</button>
            <button class="primary" (click)="run(false)" [disabled]="!xml() || busy() || !report()?.ok">Import as a new draft</button>
          </div>
        </section>
        <section class="card">
          <h2 style="margin-top:0">Report</h2>
          @if (report(); as r) {
            <p class="banner" [class.ok]="r.ok" [class.err]="!r.ok">
              @if (r.ok) { Ready: {{ r.preview?.title ?? r.name }}, {{ r.preview?.nodes ?? r.stats['nodes'] }} steps and {{ r.preview?.edges ?? r.stats['edges'] }} flows. }
              @else { {{ r.message ?? 'The file cannot be imported as it is. Nothing was saved.' }} }
            </p>
            <table>
              <tbody>@for (k of statKeys(r); track k) { <tr><td class="muted">{{ k }}</td><td>{{ r.stats[k] }}</td></tr> }</tbody>
            </table>
            @for (d of r.diagnostics; track $index) {
              <div class="row" style="margin:.25rem 0"><span class="pill" [class]="'pill ' + d.severity">{{ d.severity }}</span>
                <span class="mono">{{ d.code }}</span><span>{{ d.message }}</span>
                @if (d.elementId) { <span class="muted mono">{{ d.elementId }}</span> }
                @if (d.line) { <span class="muted">line {{ d.line }}</span> }</div>
            }
            @if (r.compile; as c) {
              <p class="muted">Compiler: {{ c.ok ? 'compiles' : 'has errors to fix in the designer' }} @if (c.semanticHash) { <span class="digest">{{ c.semanticHash.slice(0, 16) }}</span> }</p>
            }
          } @else { <p class="muted">Run a dry run to see what will come across.</p> }
        </section>
      </div>
    </div>
  `,
})
export class ImportPage {
  readonly project = input.required<string>();
  private api = inject(Api);
  private router = inject(Router);
  readonly xml = signal('');
  name = '';
  mapConditions = true;
  readonly report = signal<ImportReport | null>(null);
  readonly busy = signal(false);
  readonly error = signal('');

  pick(ev: Event): void {
    const file = (ev.target as HTMLInputElement).files?.[0];
    if (!file) return;
    if (file.size > MAX_BYTES) { this.error.set('That file is larger than 1 MB.'); return; }
    this.error.set('');
    void file.text().then((t) => { this.xml.set(t); this.report.set(null); });
  }

  statKeys(r: ImportReport): string[] { return Object.keys(r.stats ?? {}); }

  run(dryRun: boolean): void {
    this.busy.set(true);
    this.error.set('');
    this.api.importBpmn(this.project(), this.xml(), { name: this.name.trim() || undefined, mapConditionText: this.mapConditions, dryRun }).subscribe({
      next: (r) => {
        this.busy.set(false);
        this.report.set(r);
        if (!dryRun && r.id) void this.router.navigate(['/designer', this.project(), r.id]);
      },
      error: (e: unknown) => {
        this.busy.set(false);
        if (e instanceof HttpErrorResponse && e.status === 422 && e.error && Array.isArray(e.error.diagnostics)) this.report.set({ ...(e.error as ImportReport), ok: false });
        else this.error.set(errorText(e));
      },
    });
  }
}
