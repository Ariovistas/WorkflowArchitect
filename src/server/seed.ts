// Synthetic demo directory: people, two projects and four processes. Every name is made up.
import { invoiceModel, leaveModel, onboardingModel, procurementModel, type ProcessModel } from '../core/index.js';
import { demoHash } from './auth.js';
import type { ProjectRole, State } from './store.js';

/** The shared demo password. Override with WA_DEMO_PASSWORD; never reuse a real password here. */
export const DEFAULT_DEMO_PASSWORD = 'demo-only-password';

export const DEMO_USERS: { id: string; name: string; taskRoles: string[] }[] = [
  { id: 'ana', name: 'Ana Designer', taskRoles: [] },
  { id: 'rui', name: 'Rui Reviewer', taskRoles: [] },
  { id: 'pat', name: 'Pat Requester', taskRoles: ['requester'] },
  { id: 'mo', name: 'Mo Manager', taskRoles: ['manager'] },
  { id: 'lee', name: 'Lee Deputy Manager', taskRoles: ['manager'] },
  { id: 'fin', name: 'Fin Finance', taskRoles: ['finance'] },
  { id: 'obs', name: 'Obi Observer', taskRoles: [] },
  { id: 'cleo', name: 'Cleo Clerk', taskRoles: ['clerk'] },
  { id: 'hana', name: 'Hana People Team', taskRoles: ['hr', 'requester'] },
  { id: 'ivo', name: 'Ivo IT Desk', taskRoles: ['it'] },
  { id: 'fay', name: 'Fay Facilities', taskRoles: ['facilities'] },
];

const MEMBERS: Record<string, [string, ProjectRole][]> = {
  p1: [['ana', 'admin'], ['rui', 'reviewer'], ['pat', 'participant'], ['mo', 'participant'], ['fin', 'participant'], ['obs', 'observer'], ['cleo', 'participant'], ['lee', 'participant']],
  p2: [['ana', 'admin'], ['rui', 'reviewer'], ['hana', 'designer'], ['mo', 'participant'], ['ivo', 'participant'], ['fay', 'participant'], ['pat', 'participant'], ['obs', 'observer'], ['lee', 'participant']],
};

const PROCESSES: { projectId: string; id: string; name: string; model: () => ProcessModel }[] = [
  { projectId: 'p1', id: 'pr1', name: 'Purchase request', model: procurementModel },
  { projectId: 'p1', id: 'pr2', name: 'Invoice approval', model: invoiceModel },
  { projectId: 'p2', id: 'pr3', name: 'Employee onboarding', model: onboardingModel },
  { projectId: 'p2', id: 'pr4', name: 'Leave request', model: leaveModel },
];

export function seedWith(password: string): (s: State) => void {
  return (s) => {
    const hash = demoHash(password);
    for (const u of DEMO_USERS) s.users.push({ ...u, taskRoles: [...u.taskRoles], passwordHash: hash, status: 'active' });
    s.projects.push(
      { id: 'p1', name: 'Procurement (demo)', archived: false, createdAt: 0 },
      { id: 'p2', name: 'People Ops (demo)', archived: false, createdAt: 0 },
    );
    s.counters.project = 2;
    for (const [projectId, list] of Object.entries(MEMBERS)) {
      for (const [userId, role] of list) s.memberships.push({ projectId, userId, role, rev: 1 });
    }
    for (const p of PROCESSES) {
      s.processes.push({
        projectId: p.projectId, id: p.id, name: p.name,
        draft: { rev: 1, model: { ...p.model(), id: p.id }, author: 'ana', savedAt: 0 },
        versions: [], reviews: [],
      });
    }
    s.counters.process = PROCESSES.length;
  };
}
