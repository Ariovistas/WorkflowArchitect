import { Component, OnInit, computed, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Api, Member, ProjectInfo, UserInfo, errorText, session } from './api.service';

const ROLES = ['admin', 'designer', 'reviewer', 'participant', 'observer'];
const ABOUT: Record<string, string> = {
  admin: 'everything, including members and operating cases',
  designer: 'edit drafts, import, simulate, start cases',
  reviewer: 'review and publish, see every task',
  participant: 'start cases and work their own tasks',
  observer: 'read only, sees every task',
};

/** Project members and roles (plan C03). Changes carry the revision the admin saw, so two admins cannot overwrite each other. */
@Component({
  selector: 'wa-members',
  imports: [FormsModule],
  template: `
    <div class="page">
      <div class="row"><h1>Members</h1><span class="spacer"></span>
        @if (project_(); as p) {
          @if (p.archived) { <span class="pill warning">archived, read only</span> }
          @if (isAdmin()) { <button [class.danger]="!p.archived" (click)="toggleArchive(p)">{{ p.archived ? 'Restore project' : 'Archive project' }}</button> }
        }
      </div>
      @if (message(); as m) { <div [class]="'banner ' + m.kind" role="status">{{ m.text }}</div> }
      <table class="card">
        <thead><tr><th>Person</th><th>Task roles</th><th>Project role</th><th></th></tr></thead>
        <tbody>
          @for (m of members(); track m.userId) {
            <tr>
              <td>{{ m.name }} <span class="mono muted">{{ m.userId }}</span></td>
              <td class="muted">{{ m.taskRoles.join(', ') }}</td>
              <td>
                @if (isAdmin()) {
                  <select [ngModel]="m.role" (ngModelChange)="setRole(m, $event)" [attr.aria-label]="'Role for ' + m.name">
                    @for (r of roles; track r) { <option [value]="r">{{ r }}</option> }
                  </select>
                } @else { {{ m.role }} }
              </td>
              <td>@if (isAdmin() && m.userId !== me()) { <button class="ghost" (click)="remove(m)">Remove</button> }</td>
            </tr>
          }
        </tbody>
      </table>

      @if (isAdmin()) {
        <h2>Add someone</h2>
        <div class="row">
          <select [(ngModel)]="addUser" aria-label="Person">
            <option value="">Choose a person...</option>
            @for (u of candidates(); track u.id) { <option [value]="u.id">{{ u.name }} ({{ u.taskRoles.join(', ') }})</option> }
          </select>
          <select [(ngModel)]="addRole" aria-label="Role">@for (r of roles; track r) { <option [value]="r">{{ r }}</option> }</select>
          <button class="primary" (click)="add()" [disabled]="!addUser">Add</button>
        </div>
      }
      <h2>What each role can do</h2>
      <ul>@for (r of roles; track r) { <li><b>{{ r }}</b>: <span class="muted">{{ about[r] }}</span></li> }</ul>
    </div>
  `,
})
export class MembersPage implements OnInit {
  readonly project = input.required<string>();
  private api = inject(Api);
  readonly roles = ROLES;
  readonly about = ABOUT;
  readonly members = signal<Member[]>([]);
  readonly users = signal<UserInfo[]>([]);
  readonly project_ = signal<ProjectInfo | null>(null);
  readonly message = signal<{ kind: string; text: string } | null>(null);
  readonly me = computed(() => session()?.user.id ?? '');
  readonly isAdmin = computed(() => this.members().some((m) => m.userId === this.me() && m.role === 'admin'));
  readonly candidates = computed(() => this.users().filter((u) => !this.members().some((m) => m.userId === u.id)));
  addUser = '';
  addRole = 'participant';

  ngOnInit(): void {
    this.load();
    this.api.users().subscribe({ next: (u) => this.users.set(u), error: () => this.users.set([]) });
  }

  load(): void {
    this.api.members(this.project()).subscribe({ next: (m) => this.members.set(m), error: (e) => this.fail(e) });
    this.api.projects().subscribe({ next: (ps) => this.project_.set(ps.find((p) => p.id === this.project()) ?? null), error: () => undefined });
  }

  private fail(e: unknown): void { this.message.set({ kind: 'err', text: errorText(e) }); this.load(); }

  setRole(m: Member, role: string): void {
    this.api.setMember(this.project(), m.userId, role, m.rev).subscribe({
      next: () => { this.message.set({ kind: 'ok', text: `${m.name} is now ${role}.` }); this.load(); },
      error: (e) => this.fail(e),
    });
  }
  add(): void {
    this.api.setMember(this.project(), this.addUser, this.addRole).subscribe({
      next: () => { this.message.set({ kind: 'ok', text: 'Added.' }); this.addUser = ''; this.load(); },
      error: (e) => this.fail(e),
    });
  }
  remove(m: Member): void {
    if (!confirm(`Remove ${m.name} from this project? Their open tasks stay in the queue.`)) return;
    this.api.removeMember(this.project(), m.userId).subscribe({ next: () => { this.message.set({ kind: 'ok', text: `Removed ${m.name}.` }); this.load(); }, error: (e) => this.fail(e) });
  }
  toggleArchive(p: ProjectInfo): void {
    if (!p.archived && !confirm('Archive this project? It becomes read only until an admin restores it.')) return;
    this.api.archive(this.project(), !p.archived).subscribe({ next: () => this.load(), error: (e) => this.fail(e) });
  }
}
