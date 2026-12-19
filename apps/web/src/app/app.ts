import { Component, computed, inject, signal } from '@angular/core';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { filter } from 'rxjs';
import { Api, session } from './api.service';

const PROJECT_ROUTES = new Set(['designer', 'simulation', 'review', 'tasks', 'instances', 'reports', 'members', 'import']);
const PROCESS_ROUTES = new Set(['designer', 'simulation', 'review']);
const LAST = 'wa.lastPlace';

/** Shell: project-aware navigation, the signed-in person and sign-out. Identity comes only from the session. */
@Component({
  selector: 'wa-root',
  imports: [RouterOutlet, RouterLink, RouterLinkActive],
  template: `
    <a class="skip" href="#main">Skip to content</a>
    @if (session(); as s) {
      <header class="topbar">
        <a class="brand" routerLink="/projects"><span class="mark" aria-hidden="true"></span>WorkflowArchitect</a>
        <nav aria-label="Main">
          <a routerLink="/projects" routerLinkActive="on">Projects</a>
          @if (place().project; as p) {
            @if (place().process; as pr) {
              <a [routerLink]="['/designer', p, pr]" routerLinkActive="on">Designer</a>
              <a [routerLink]="['/review', p, pr]" routerLinkActive="on">Review</a>
              <a [routerLink]="['/simulation', p, pr]" routerLinkActive="on">Simulation</a>
            }
            <a [routerLink]="['/tasks', p]" routerLinkActive="on">Inbox</a>
            <a [routerLink]="['/instances', p]" routerLinkActive="on">Instances</a>
            <a [routerLink]="['/reports', p]" routerLinkActive="on">Reports</a>
            <a [routerLink]="['/members', p]" routerLinkActive="on">Members</a>
          }
        </nav>
        <div class="who">
          <span>Signed in as <b>{{ s.user.name }}</b></span>
          <button class="ghost" type="button" (click)="signOut()">Sign out</button>
        </div>
      </header>
    }
    <main id="main">
      <router-outlet />
    </main>
  `,
})
export class App {
  private api = inject(Api);
  private router = inject(Router);
  readonly session = session;
  private readonly lastPlace = signal<{ project: string | null; process: string | null }>(this.restore());
  readonly place = computed(() => this.lastPlace());

  constructor() {
    this.router.events.pipe(filter((e): e is NavigationEnd => e instanceof NavigationEnd)).subscribe((e) => {
      const seg = e.urlAfterRedirects.split('?')[0].split('/').filter(Boolean);
      if (!PROJECT_ROUTES.has(seg[0]) || !seg[1]) return;
      const prev = this.lastPlace();
      const process = PROCESS_ROUTES.has(seg[0]) && seg[2] ? seg[2] : prev.project === seg[1] ? prev.process : null;
      const next = { project: seg[1], process };
      this.lastPlace.set(next);
      sessionStorage.setItem(LAST, JSON.stringify(next));
    });
  }

  private restore(): { project: string | null; process: string | null } {
    try {
      const v = JSON.parse(sessionStorage.getItem(LAST) ?? 'null') as { project?: unknown; process?: unknown } | null;
      const ok = (x: unknown) => (typeof x === 'string' && /^[a-z0-9]{1,16}$/.test(x) ? x : null);
      return { project: ok(v?.project), process: ok(v?.process) };
    } catch { return { project: null, process: null }; }
  }

  signOut(): void {
    this.api.logout().subscribe({
      complete: () => { session.set(null); sessionStorage.removeItem(LAST); void this.router.navigate(['/login']); },
      error: () => { session.set(null); void this.router.navigate(['/login']); },
    });
  }
}
