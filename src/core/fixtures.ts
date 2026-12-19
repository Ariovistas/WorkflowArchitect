// Synthetic example processes. No real people, companies or records.
import { parseExpr } from './expr.js';
import type { Edge, LayoutBox, ProcessModel, ProcessNode } from './model.js';

const W = 132;
const H = 56;
const G = 44;

function box(nodeId: string, x: number, y: number, kind: ProcessNode['kind']): LayoutBox {
  const small = kind === 'start' || kind === 'end';
  const gate = kind.endsWith('Split') || kind.endsWith('Join');
  const w = small ? G : gate ? G + 12 : W;
  const h = small ? G : gate ? G + 12 : H;
  return { nodeId, x, y, width: w, height: h };
}

/**
 * Purchase request (plan S05 walkthrough):
 * start -> request -> route(amount <= 5000) -> [manager | finance] -> routeJoin
 *   -> decision(approved?) -> [ parallel{ record | hold -> review } | rejected bypass ] -> decisionJoin -> end
 */
export function procurementModel(): ProcessModel {
  const nodes: ProcessNode[] = [
    { id: 'start', kind: 'start', label: 'Request raised', laneId: 'requesters' },
    {
      id: 'request', kind: 'human', label: 'Fill purchase request', laneId: 'requesters',
      config: { role: 'requester', form: { fields: [
        { variable: 'item', label: 'Item', required: true },
        { variable: 'amount', label: 'Amount (whole rupees)', required: true },
      ] } },
    },
    { id: 'route', kind: 'xorSplit', label: 'Amount within manager limit?', pairId: 'routeJoin', laneId: 'approvers' },
    {
      id: 'managerApproval', kind: 'human', label: 'Manager decision', laneId: 'approvers',
      config: { role: 'manager', form: { fields: [{ variable: 'approval', label: 'Decision', required: true }] } },
    },
    {
      id: 'financeApproval', kind: 'human', label: 'Finance decision', laneId: 'approvers',
      config: { role: 'finance', form: { fields: [{ variable: 'approval', label: 'Decision', required: true }] } },
    },
    { id: 'routeJoin', kind: 'xorJoin', label: 'Decision made', pairId: 'route', laneId: 'approvers' },
    { id: 'decision', kind: 'xorSplit', label: 'Approved?', pairId: 'decisionJoin', laneId: 'approvers' },
    { id: 'parallel', kind: 'andSplit', label: 'Record and review', pairId: 'parallelJoin', laneId: 'operations' },
    {
      id: 'recordApproval', kind: 'assignment', label: 'Record approved amount', laneId: 'operations',
      config: { assign: [
        { target: 'recordDone', expr: parseExpr('true') },
        { target: 'approvedAmount', expr: parseExpr('amount') },
      ] },
    },
    { id: 'holdWindow', kind: 'delay', label: 'Budget hold window', laneId: 'operations', config: { durationMs: 60_000 } },
    {
      id: 'reserveReview', kind: 'assignment', label: 'Mark budget reviewed', laneId: 'operations',
      config: { assign: [{ target: 'reviewDone', expr: parseExpr('true') }] },
    },
    { id: 'parallelJoin', kind: 'andJoin', label: 'Both done', pairId: 'parallel', laneId: 'operations' },
    { id: 'decisionJoin', kind: 'xorJoin', label: 'Closed', pairId: 'decision', laneId: 'approvers' },
    { id: 'end', kind: 'end', label: 'Request closed', laneId: 'approvers' },
  ];
  const edges: Edge[] = [
    { id: 'e_start', from: 'start', to: 'request' },
    { id: 'e_request', from: 'request', to: 'route' },
    { id: 'e_to_manager', from: 'route', to: 'managerApproval', condition: parseExpr('amount <= 5000'), priority: 1 },
    { id: 'e_to_finance', from: 'route', to: 'financeApproval', isDefault: true },
    { id: 'e_manager_done', from: 'managerApproval', to: 'routeJoin' },
    { id: 'e_finance_done', from: 'financeApproval', to: 'routeJoin' },
    { id: 'e_route_joined', from: 'routeJoin', to: 'decision' },
    { id: 'e_approved', from: 'decision', to: 'parallel', condition: parseExpr('approval == "approved"'), priority: 1 },
    { id: 'e_rejected', from: 'decision', to: 'decisionJoin', isDefault: true },
    { id: 'e_to_record', from: 'parallel', to: 'recordApproval' },
    { id: 'e_to_hold', from: 'parallel', to: 'holdWindow' },
    { id: 'e_record_done', from: 'recordApproval', to: 'parallelJoin' },
    { id: 'e_hold_done', from: 'holdWindow', to: 'reserveReview' },
    { id: 'e_review_done', from: 'reserveReview', to: 'parallelJoin' },
    { id: 'e_parallel_joined', from: 'parallelJoin', to: 'decisionJoin' },
    { id: 'e_closed', from: 'decisionJoin', to: 'end' },
  ];
  const at: [string, number, number][] = [
    ['start', 30, 60], ['request', 110, 54], ['route', 290, 52],
    ['managerApproval', 390, 0], ['financeApproval', 390, 110], ['routeJoin', 570, 52],
    ['decision', 670, 52], ['parallel', 790, 190], ['recordApproval', 900, 140], ['holdWindow', 900, 250],
    ['reserveReview', 1070, 250], ['parallelJoin', 1240, 190], ['decisionJoin', 1340, 52], ['end', 1450, 60],
  ];
  const kindOf = new Map(nodes.map((n) => [n.id, n.kind]));
  return {
    schemaVersion: 1,
    id: 'purchase-request',
    title: 'Purchase request',
    variables: [
      { name: 'requester', type: 'string', maxLength: 80, input: true },
      { name: 'item', type: 'string', maxLength: 120 },
      { name: 'amount', type: 'integer', min: 1, max: 10_000_000 },
      { name: 'approval', type: 'enum', values: ['approved', 'rejected'] },
      { name: 'recordDone', type: 'boolean' },
      { name: 'reviewDone', type: 'boolean' },
      { name: 'approvedAmount', type: 'integer' },
    ],
    nodes,
    edges,
    lanes: [
      { id: 'requesters', name: 'Requesters' },
      { id: 'approvers', name: 'Approvers' },
      { id: 'operations', name: 'Operations' },
    ],
    layout: at.map(([id, x, y]) => box(id, x, y, kindOf.get(id)!)),
  };
}

/** The demo's deliberate mistake: the review branch skips its parallel join. */
export function procurementWithCrossBranchEdge(): ProcessModel {
  const m = procurementModel();
  const e = m.edges.find((x) => x.id === 'e_review_done')!;
  e.to = 'decisionJoin';
  return m;
}

/** Both parallel branches write the same variable. */
export function procurementWithWriteConflict(): ProcessModel {
  const m = procurementModel();
  const review = m.nodes.find((n) => n.id === 'reserveReview')!;
  review.config = { assign: [{ target: 'recordDone', expr: parseExpr('true') }] };
  return m;
}

export function blankModel(id: string, title: string): ProcessModel {
  return {
    schemaVersion: 1,
    id,
    title,
    variables: [],
    nodes: [
      { id: 'start', kind: 'start', label: 'Start' },
      { id: 'end', kind: 'end', label: 'End' },
    ],
    edges: [{ id: 'e1', from: 'start', to: 'end' }],
    lanes: [],
    layout: [box('start', 40, 80, 'start'), box('end', 300, 80, 'end')],
  };
}

/** Single-queue model used by the hand-calculated simulation oracle. */
export function singleTaskModel(): ProcessModel {
  return {
    schemaVersion: 1,
    id: 'single-task',
    title: 'Single task',
    variables: [],
    nodes: [
      { id: 'start', kind: 'start', label: 'Start' },
      { id: 'work', kind: 'human', label: 'Work', config: { role: 'clerk', form: { fields: [] } } },
      { id: 'end', kind: 'end', label: 'End' },
    ],
    edges: [
      { id: 'e1', from: 'start', to: 'work' },
      { id: 'e2', from: 'work', to: 'end' },
    ],
    lanes: [],
    layout: [box('start', 0, 0, 'start'), box('work', 100, 0, 'human'), box('end', 300, 0, 'end')],
  };
}

function layoutOf(nodes: ProcessNode[], at: [string, number, number][]): LayoutBox[] {
  const kindOf = new Map(nodes.map((n) => [n.id, n.kind]));
  return at.map(([id, x, y]) => box(id, x, y, kindOf.get(id)!));
}

/**
 * Employee onboarding: one parallel block with three branches (IT, facilities, a welcome
 * window followed by an HR check), then a manager check-in that decides whether the
 * probation plan is needed.
 */
export function onboardingModel(): ProcessModel {
  const nodes: ProcessNode[] = [
    { id: 'start', kind: 'start', label: 'Offer accepted', laneId: 'hr' },
    {
      id: 'profile', kind: 'human', label: 'Complete starter profile', laneId: 'hr',
      config: { role: 'hr', form: { fields: [
        { variable: 'team', label: 'Team', required: true },
        { variable: 'laptop', label: 'Laptop model', required: true },
      ] } },
    },
    { id: 'setup', kind: 'andSplit', label: 'Prepare in parallel', pairId: 'setupJoin', laneId: 'hr' },
    {
      id: 'accounts', kind: 'human', label: 'Create accounts', laneId: 'it',
      config: { role: 'it', form: { fields: [{ variable: 'accountsReady', label: 'Accounts created', required: true }] } },
    },
    {
      id: 'desk', kind: 'human', label: 'Prepare desk and badge', laneId: 'facilities',
      config: { role: 'facilities', form: { fields: [{ variable: 'deskReady', label: 'Desk ready', required: true }] } },
    },
    { id: 'welcomeWindow', kind: 'delay', label: 'Welcome window (2 min demo)', laneId: 'hr', config: { durationMs: 120_000 } },
    {
      id: 'welcomePack', kind: 'assignment', label: 'Mark welcome pack sent', laneId: 'hr',
      config: { assign: [{ target: 'welcomeSent', expr: parseExpr('true') }] },
    },
    { id: 'setupJoin', kind: 'andJoin', label: 'Ready for day one', pairId: 'setup', laneId: 'hr' },
    {
      id: 'checkIn', kind: 'human', label: 'Manager check-in', laneId: 'managers',
      config: { role: 'manager', form: { fields: [{ variable: 'needsPlan', label: 'Needs a learning plan', required: true }] } },
    },
    { id: 'planNeeded', kind: 'xorSplit', label: 'Learning plan needed?', pairId: 'planJoin', laneId: 'managers' },
    {
      id: 'learningPlan', kind: 'human', label: 'Write learning plan', laneId: 'hr',
      config: { role: 'hr', form: { fields: [{ variable: 'planWeeks', label: 'Plan length (weeks)', required: true }] } },
    },
    { id: 'planJoin', kind: 'xorJoin', label: 'Onboarding settled', pairId: 'planNeeded', laneId: 'managers' },
    { id: 'end', kind: 'end', label: 'Onboarded', laneId: 'managers' },
  ];
  const edges: Edge[] = [
    { id: 'e_start', from: 'start', to: 'profile' },
    { id: 'e_profile', from: 'profile', to: 'setup' },
    { id: 'e_to_accounts', from: 'setup', to: 'accounts' },
    { id: 'e_to_desk', from: 'setup', to: 'desk' },
    { id: 'e_to_welcome', from: 'setup', to: 'welcomeWindow' },
    { id: 'e_accounts_done', from: 'accounts', to: 'setupJoin' },
    { id: 'e_desk_done', from: 'desk', to: 'setupJoin' },
    { id: 'e_welcome_wait', from: 'welcomeWindow', to: 'welcomePack' },
    { id: 'e_welcome_done', from: 'welcomePack', to: 'setupJoin' },
    { id: 'e_setup_done', from: 'setupJoin', to: 'checkIn' },
    { id: 'e_check_done', from: 'checkIn', to: 'planNeeded' },
    { id: 'e_plan_yes', from: 'planNeeded', to: 'learningPlan', condition: parseExpr('needsPlan == true'), priority: 1 },
    { id: 'e_plan_no', from: 'planNeeded', to: 'planJoin', isDefault: true },
    { id: 'e_plan_written', from: 'learningPlan', to: 'planJoin' },
    { id: 'e_done', from: 'planJoin', to: 'end' },
  ];
  return {
    schemaVersion: 1,
    id: 'employee-onboarding',
    title: 'Employee onboarding',
    variables: [
      { name: 'starter', type: 'string', maxLength: 80, input: true },
      { name: 'startDate', type: 'string', maxLength: 10, input: true },
      { name: 'team', type: 'enum', values: ['platform', 'design', 'sales', 'support'] },
      { name: 'laptop', type: 'enum', values: ['standard-14', 'performance-16'] },
      { name: 'accountsReady', type: 'boolean' },
      { name: 'deskReady', type: 'boolean' },
      { name: 'welcomeSent', type: 'boolean' },
      { name: 'needsPlan', type: 'boolean' },
      { name: 'planWeeks', type: 'integer', min: 1, max: 26 },
    ],
    nodes,
    edges,
    lanes: [
      { id: 'hr', name: 'People team' },
      { id: 'it', name: 'IT' },
      { id: 'facilities', name: 'Facilities' },
      { id: 'managers', name: 'Managers' },
    ],
    layout: layoutOf(nodes, [
      ['start', 30, 120], ['profile', 110, 114], ['setup', 290, 112],
      ['accounts', 400, 0], ['desk', 400, 110], ['welcomeWindow', 400, 220], ['welcomePack', 570, 220],
      ['setupJoin', 740, 112], ['checkIn', 840, 114], ['planNeeded', 1010, 112],
      ['learningPlan', 1110, 220], ['planJoin', 1290, 112], ['end', 1400, 120],
    ]),
  };
}

/**
 * Supplier invoice approval: a three-way exclusive choice by amount (guards evaluated in
 * priority order, default last) and a restricted bank reference that never appears in
 * reports, events or exports.
 */
export function invoiceModel(): ProcessModel {
  const nodes: ProcessNode[] = [
    { id: 'start', kind: 'start', label: 'Invoice received', laneId: 'ap' },
    {
      id: 'capture', kind: 'human', label: 'Capture invoice', laneId: 'ap',
      config: { role: 'clerk', form: { fields: [
        { variable: 'supplier', label: 'Supplier (synthetic)', required: true },
        { variable: 'amount', label: 'Amount (whole rupees)', required: true },
        { variable: 'bankRef', label: 'Bank reference (restricted)', required: true },
      ] } },
    },
    { id: 'tier', kind: 'xorSplit', label: 'Approval tier', pairId: 'tierJoin', laneId: 'ap' },
    {
      id: 'autoApprove', kind: 'assignment', label: 'Auto-approve small invoice', laneId: 'ap',
      config: { assign: [{ target: 'approval', expr: parseExpr('"approved"') }] },
    },
    {
      id: 'managerSign', kind: 'human', label: 'Budget owner sign-off', laneId: 'approvers',
      config: { role: 'manager', form: { fields: [{ variable: 'approval', label: 'Decision', required: true }] } },
    },
    {
      id: 'cfoSign', kind: 'human', label: 'Finance director sign-off', laneId: 'approvers',
      config: { role: 'finance', form: { fields: [{ variable: 'approval', label: 'Decision', required: true }] } },
    },
    { id: 'tierJoin', kind: 'xorJoin', label: 'Signed off', pairId: 'tier', laneId: 'approvers' },
    { id: 'pay', kind: 'xorSplit', label: 'Pay?', pairId: 'payJoin', laneId: 'approvers' },
    { id: 'paymentRun', kind: 'delay', label: 'Wait for payment run', laneId: 'treasury', config: { durationMs: 300_000 } },
    {
      id: 'markPaid', kind: 'assignment', label: 'Mark paid', laneId: 'treasury',
      config: { assign: [{ target: 'paid', expr: parseExpr('true') }] },
    },
    { id: 'payJoin', kind: 'xorJoin', label: 'Closed', pairId: 'pay', laneId: 'approvers' },
    { id: 'end', kind: 'end', label: 'Invoice closed', laneId: 'approvers' },
  ];
  const edges: Edge[] = [
    { id: 'e_start', from: 'start', to: 'capture' },
    { id: 'e_captured', from: 'capture', to: 'tier' },
    { id: 'e_small', from: 'tier', to: 'autoApprove', condition: parseExpr('amount <= 10000'), priority: 1 },
    { id: 'e_medium', from: 'tier', to: 'managerSign', condition: parseExpr('amount <= 250000'), priority: 2 },
    { id: 'e_large', from: 'tier', to: 'cfoSign', isDefault: true },
    { id: 'e_auto_done', from: 'autoApprove', to: 'tierJoin' },
    { id: 'e_manager_done', from: 'managerSign', to: 'tierJoin' },
    { id: 'e_cfo_done', from: 'cfoSign', to: 'tierJoin' },
    { id: 'e_signed', from: 'tierJoin', to: 'pay' },
    { id: 'e_pay', from: 'pay', to: 'paymentRun', condition: parseExpr('approval == "approved"'), priority: 1 },
    { id: 'e_no_pay', from: 'pay', to: 'payJoin', isDefault: true },
    { id: 'e_run_due', from: 'paymentRun', to: 'markPaid' },
    { id: 'e_paid', from: 'markPaid', to: 'payJoin' },
    { id: 'e_closed', from: 'payJoin', to: 'end' },
  ];
  return {
    schemaVersion: 1,
    id: 'invoice-approval',
    title: 'Supplier invoice approval',
    variables: [
      { name: 'supplier', type: 'string', maxLength: 80 },
      { name: 'amount', type: 'integer', min: 1, max: 100_000_000 },
      { name: 'bankRef', type: 'string', maxLength: 40, restricted: true },
      { name: 'approval', type: 'enum', values: ['approved', 'rejected'] },
      { name: 'paid', type: 'boolean' },
    ],
    nodes,
    edges,
    lanes: [
      { id: 'ap', name: 'Accounts payable' },
      { id: 'approvers', name: 'Approvers' },
      { id: 'treasury', name: 'Treasury' },
    ],
    layout: layoutOf(nodes, [
      ['start', 30, 120], ['capture', 110, 114], ['tier', 290, 112],
      ['autoApprove', 400, 0], ['managerSign', 400, 110], ['cfoSign', 400, 220],
      ['tierJoin', 580, 112], ['pay', 680, 112], ['paymentRun', 790, 220], ['markPaid', 960, 220],
      ['payJoin', 1130, 112], ['end', 1240, 120],
    ]),
  };
}

/** Leave request: a short approval with a cool-off timer before the calendar is updated. */
export function leaveModel(): ProcessModel {
  const nodes: ProcessNode[] = [
    { id: 'start', kind: 'start', label: 'Leave requested', laneId: 'staff' },
    {
      id: 'details', kind: 'human', label: 'Enter leave details', laneId: 'staff',
      config: { role: 'requester', form: { fields: [
        { variable: 'days', label: 'Working days', required: true },
        { variable: 'kind', label: 'Leave type', required: true },
      ] } },
    },
    {
      id: 'approve', kind: 'human', label: 'Manager approval', laneId: 'managers',
      config: { role: 'manager', form: { fields: [{ variable: 'approval', label: 'Decision', required: true }] } },
    },
    { id: 'approved', kind: 'xorSplit', label: 'Approved?', pairId: 'approvedJoin', laneId: 'managers' },
    { id: 'coolOff', kind: 'delay', label: 'Cool-off window', laneId: 'hr', config: { durationMs: 60_000 } },
    {
      id: 'book', kind: 'assignment', label: 'Book in team calendar', laneId: 'hr',
      config: { assign: [{ target: 'booked', expr: parseExpr('true') }] },
    },
    { id: 'approvedJoin', kind: 'xorJoin', label: 'Decided', pairId: 'approved', laneId: 'managers' },
    { id: 'end', kind: 'end', label: 'Request closed', laneId: 'managers' },
  ];
  const edges: Edge[] = [
    { id: 'e_start', from: 'start', to: 'details' },
    { id: 'e_details', from: 'details', to: 'approve' },
    { id: 'e_decided', from: 'approve', to: 'approved' },
    { id: 'e_yes', from: 'approved', to: 'coolOff', condition: parseExpr('approval == "approved"'), priority: 1 },
    { id: 'e_no', from: 'approved', to: 'approvedJoin', isDefault: true },
    { id: 'e_cooled', from: 'coolOff', to: 'book' },
    { id: 'e_booked', from: 'book', to: 'approvedJoin' },
    { id: 'e_closed', from: 'approvedJoin', to: 'end' },
  ];
  return {
    schemaVersion: 1,
    id: 'leave-request',
    title: 'Leave request',
    variables: [
      { name: 'employee', type: 'string', maxLength: 80, input: true },
      { name: 'days', type: 'integer', min: 1, max: 30 },
      { name: 'kind', type: 'enum', values: ['annual', 'study', 'unpaid'] },
      { name: 'approval', type: 'enum', values: ['approved', 'rejected'] },
      { name: 'booked', type: 'boolean' },
    ],
    nodes,
    edges,
    lanes: [
      { id: 'staff', name: 'Staff' },
      { id: 'managers', name: 'Managers' },
      { id: 'hr', name: 'People team' },
    ],
    layout: layoutOf(nodes, [
      ['start', 30, 60], ['details', 110, 54], ['approve', 290, 54], ['approved', 470, 52],
      ['coolOff', 570, 160], ['book', 740, 160], ['approvedJoin', 910, 52], ['end', 1010, 60],
    ]),
  };
}

export const TEMPLATES: Record<string, () => ProcessModel> = {
  procurement: procurementModel,
  onboarding: onboardingModel,
  invoice: invoiceModel,
  leave: leaveModel,
};
