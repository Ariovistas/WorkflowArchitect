import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { Api, ProcessInfo, ProjectInfo, errorText, session } from './api.service';

const TEMPLATES = [
  { id: 'blank', label: 'Blank' },
  { id: 'procurement', label: 'Purchase request' },
  { id: 'onboarding', label: 'Employee onboarding' },
  { id: 'invoice', label: 'Invoice approval' },
  { id: 'leave', label: 'Leave request' },
];

@Component({
  selector: 'wa-projects',
  imports: [RouterLink, FormsModule],
  template: `
    <div class="page">
      <h1>Projects</h1>
      <p class="lead">Model a process, prove it with the compiler and the simulator, get a second person to review it, then run it with human tasks and timers.</p>
      @if (error()) { <div class="banner err" role="alert">{{ error() }}</div> }

      <div class="grid cols-2">
        @for (p of projects(); track p.id) {
          <section class="card" [attr.aria-label]="p.name">
            <div class="row">
              <h2 style="margin:0">{{ p.name }}</h2>
              @if (p.archived) { <span class="pill warning">archived</span> }
              <span class="spacer"></span>
              <span class="muted">{{ p.running }} running</span>
              <span class="pill">{{ p.role }}</span>
            </div>
            <table>
              <thead><tr><th>Process</th><th>Draft</th><th>Published</th><th>Review</th><th></th></tr></thead>
              <tbody>
                @for (pr of processes()[p.id] ?? []; track pr.id) {
                  <tr>
                    <td>{{ pr.name }} @if (pr.importedFrom) { <span class="pill" title="Imported from BPMN">bpmn</span> }</td>
                    <td>rev {{ pr.draftRev }} <span class="muted">by {{ pr.draftAuthor }}</span></td>
                    <td>{{ pr.latestVersion ? 'v' + pr.latestVersion : 'not yet' }}</td>
                    <td><span class="pill" [class.ok]="pr.review === 'approved'" [class.warning]="pr.review === 'changes_requested'">{{ reviewLabel(pr) }}</span></td>
                    <td class="row">
                      <a [routerLink]="['/designer', p.id, pr.id]">Design</a>
                      <a [routerLink]="['/review', p.id, pr.id]">Review</a>
                      <a [routerLink]="['/simulation', p.id, pr.id]">Simulate</a>
                    </td>
                  </tr>
                } @empty {
                  <tr><td colspan="5" class="muted">No processes yet.</td></tr>
                }
              </tbody>
            </table>
            <div class="row" style="margin-top:.75rem">
              <a [routerLink]="['/tasks', p.id]">Inbox</a>
              <a [routerLink]="['/instances', p.id]">Instances</a>
              <a [routerLink]="['/reports', p.id]">Reports</a>
              <a [routerLink]="['/import', p.id]">Import BPMN</a>
            </div>
            @if (!p.archived && (p.role === 'admin' || p.role === 'designer')) {
              <div class="row" style="margin-top:.6rem">
                <input [(ngModel)]="newProcess[p.id]" placeholder="New process name" aria-label="New process name" />
                <select [(ngModel)]="template" aria-label="Template">
                  @for (t of templates; track t.id) { <option [value]="t.id">{{ t.label }}</option> }
                </select>
                <button (click)="addProcess(p.id)" [disabled]="!newProcess[p.id]">Add</button>
              </div>
            }
          </section>
        } @empty {
          <p class="muted">You are not a member of any project yet. Create one below, or ask an admin to add you.</p>
        }
      </div>

      <h2>New project</h2>
      <div class="row">
        <input [(ngModel)]="newProject" placeholder="Project name" aria-label="Project name" />
        <button class="primary" (click)="addProject()" [disabled]="!newProject">Create</button>
      </div>
    </div>
  `,
})
export class ProjectsPage {
  private api = inject(Api);
  readonly templates = TEMPLATES;
  readonly projects = signal<ProjectInfo[]>([]);
  readonly processes = signal<Record<string, ProcessInfo[]>>({});
  readonly error = signal<string | null>(null);
  newProject = '';
  newProcess: Record<string, string> = {};
  template = 'procurement';

  constructor() { this.load(); }

  reviewLabel(pr: ProcessInfo): string {
    if (pr.review === 'approved') return 'approved';
    if (pr.review === 'changes_requested') return 'changes asked';
    return pr.draftAuthor === session()?.user.id ? 'needs a reviewer' : 'not reviewed';
  }

  load(): void {
    this.api.projects().subscribe({
      next: (list) => {
        this.projects.set(list);
        for (const p of list) this.api.processes(p.id).subscribe((pr) => this.processes.update((m) => ({ ...m, [p.id]: pr })));
      },
      error: (e) => this.error.set(errorText(e)),
    });
  }

  addProject(): void {
    this.api.createProject(this.newProject).subscribe({ next: () => { this.newProject = ''; this.load(); }, error: (e) => this.error.set(errorText(e)) });
  }

  addProcess(projectId: string): void {
    this.api.createProcess(projectId, this.newProcess[projectId], this.template).subscribe({
      next: () => { this.newProcess[projectId] = ''; this.load(); },
      error: (e) => this.error.set(errorText(e)),
    });
  }
}
