import { Routes } from '@angular/router';
import { signedIn } from './api.service';

// Feature routes are lazy-loaded (plan C02). Everything but sign-in needs a session.
export const routes: Routes = [
  { path: 'login', loadComponent: () => import('./login.page').then((m) => m.LoginPage), title: 'Sign in' },
  {
    path: '', canActivateChild: [signedIn], children: [
      { path: '', pathMatch: 'full', redirectTo: 'projects' },
      { path: 'projects', loadComponent: () => import('./projects.page').then((m) => m.ProjectsPage), title: 'Projects' },
      { path: 'designer/:project/:process', loadComponent: () => import('./designer.page').then((m) => m.DesignerPage), title: 'Designer' },
      { path: 'review/:project/:process', loadComponent: () => import('./review.page').then((m) => m.ReviewPage), title: 'Review and publish' },
      { path: 'simulation/:project/:process', loadComponent: () => import('./simulation.page').then((m) => m.SimulationPage), title: 'Simulation' },
      { path: 'import/:project', loadComponent: () => import('./import.page').then((m) => m.ImportPage), title: 'Import BPMN' },
      { path: 'tasks/:project', loadComponent: () => import('./inbox.page').then((m) => m.InboxPage), title: 'Task inbox' },
      { path: 'instances/:project', loadComponent: () => import('./instances.page').then((m) => m.InstancesPage), title: 'Instances' },
      { path: 'reports/:project', loadComponent: () => import('./reports.page').then((m) => m.ReportsPage), title: 'Reports' },
      { path: 'members/:project', loadComponent: () => import('./members.page').then((m) => m.MembersPage), title: 'Members' },
    ],
  },
  { path: '**', redirectTo: 'projects' },
];
