import { Component, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { Api, errorText, session } from './api.service';

/** Sign-in. Demo hints (the seeded people) show only when the server runs with --demo-hints. */
@Component({
  selector: 'wa-login',
  imports: [FormsModule],
  template: `
    <section class="login card">
      <h1><span class="mark" aria-hidden="true"></span> WorkflowArchitect</h1>
      <p class="muted">Design, review, simulate and run approval workflows.</p>
      <form (ngSubmit)="submit()" class="grid">
        <label>Username <input name="u" autocomplete="username" [(ngModel)]="username" required /></label>
        <label>Password <input name="p" type="password" autocomplete="current-password" [(ngModel)]="password" required /></label>
        <button class="primary" type="submit" [disabled]="busy() || !username || !password">Sign in</button>
      </form>
      @if (error()) { <p class="banner err" role="alert">{{ error() }}</p> }
      @if (hints().length) {
        <details class="hints">
          <summary>Demo people</summary>
          <p class="muted">This server was started with demo hints. Every seeded person shares the demo password you set with WA_DEMO_PASSWORD.</p>
          <ul>
            @for (h of hints(); track h.id) {
              <li><button type="button" class="ghost" (click)="username = h.id">{{ h.name }}</button> <span class="mono muted">{{ h.id }}</span></li>
            }
          </ul>
        </details>
      }
    </section>
  `,
})
export class LoginPage {
  private api = inject(Api);
  private router = inject(Router);
  readonly next = input<string>('');
  username = '';
  password = '';
  readonly busy = signal(false);
  readonly error = signal('');
  readonly hints = signal<{ id: string; name: string }[]>([]);

  constructor() {
    this.api.demoUsers().subscribe({ next: (r) => this.hints.set(r.hints ? r.users : []), error: () => this.hints.set([]) });
  }

  submit(): void {
    this.busy.set(true);
    this.error.set('');
    this.api.login(this.username.trim(), this.password).subscribe({
      next: (s) => {
        session.set(s);
        this.password = '';
        const target = this.next();
        // Only same-app paths: never follow an absolute or protocol-relative URL from the query string.
        const safe = /^\/(?!\/)[\w\-/?=&.]*$/.test(target) && !target.startsWith('/login') ? target : '/projects';
        void this.router.navigateByUrl(safe);
      },
      error: (e) => { this.busy.set(false); this.error.set(errorText(e)); },
    });
  }
}
