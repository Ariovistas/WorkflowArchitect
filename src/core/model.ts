// Canonical process model (plan S04 / contracts). One process per revision.
import type { Expr } from './expr.js';
import { digest } from './canonical.js';

export const SCHEMA_VERSION = 1;

export type NodeKind =
  | 'start'
  | 'end'
  | 'human'
  | 'assignment'
  | 'delay'
  | 'xorSplit'
  | 'xorJoin'
  | 'andSplit'
  | 'andJoin';

export const NODE_KINDS: readonly NodeKind[] = [
  'start', 'end', 'human', 'assignment', 'delay', 'xorSplit', 'xorJoin', 'andSplit', 'andJoin',
];

export type VarType = 'boolean' | 'integer' | 'string' | 'enum';

export interface VariableDecl {
  name: string;
  type: VarType;
  /** enum members */
  values?: string[];
  /** strings only; default 200 */
  maxLength?: number;
  /** integers only */
  min?: number;
  max?: number;
  /** provided when an instance starts (required) */
  input?: boolean;
  /** omitted from reports and event payloads */
  restricted?: boolean;
}

export interface FormField {
  /** variable written by this field */
  variable: string;
  label: string;
  required: boolean;
}

export interface HumanConfig {
  role: string;
  form: { fields: FormField[] };
}

export interface AssignmentConfig {
  assign: { target: string; expr: Expr }[];
}

export interface DelayConfig {
  durationMs: number;
}

export interface ProcessNode {
  id: string;
  kind: NodeKind;
  label: string;
  laneId?: string;
  /** split <-> join pairing (each names the other) */
  pairId?: string;
  config?: HumanConfig | AssignmentConfig | DelayConfig | Record<string, never>;
}

export interface Edge {
  id: string;
  from: string;
  to: string;
  /** typed guard, exclusive split edges only */
  condition?: Expr;
  /** unique evaluation order among guarded edges of one split (lower first) */
  priority?: number;
  isDefault?: boolean;
}

export interface Lane {
  id: string;
  name: string;
}

export interface LayoutBox {
  nodeId: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ProcessModel {
  schemaVersion: number;
  id: string;
  title: string;
  variables: VariableDecl[];
  nodes: ProcessNode[];
  edges: Edge[];
  lanes: Lane[];
  layout: LayoutBox[];
}

export function humanConfig(node: ProcessNode): HumanConfig {
  return (node.config ?? { role: '', form: { fields: [] } }) as HumanConfig;
}
export function assignmentConfig(node: ProcessNode): AssignmentConfig {
  return (node.config ?? { assign: [] }) as AssignmentConfig;
}
export function delayConfig(node: ProcessNode): DelayConfig {
  return (node.config ?? { durationMs: 0 }) as DelayConfig;
}

/** Hash of everything that changes behaviour: kinds, pairing, config, routing, variables. */
export function semanticHash(model: ProcessModel): string {
  return digest('semantic', {
    schemaVersion: model.schemaVersion,
    variables: [...model.variables].sort((a, b) => cmp(a.name, b.name)),
    nodes: [...model.nodes]
      .map((n) => ({ id: n.id, kind: n.kind, pairId: n.pairId ?? null, config: n.config ?? {} }))
      .sort((a, b) => cmp(a.id, b.id)),
    edges: [...model.edges]
      .map((e) => ({
        id: e.id, from: e.from, to: e.to,
        condition: e.condition ?? null, priority: e.priority ?? null, isDefault: e.isDefault ?? false,
      }))
      .sort((a, b) => cmp(a.id, b.id)),
  });
}

/** Hash of labels, lanes and layout: changes reviewers see but the engine ignores. */
export function presentationHash(model: ProcessModel): string {
  return digest('presentation', {
    title: model.title,
    labels: [...model.nodes].map((n) => ({ id: n.id, label: n.label, laneId: n.laneId ?? null })).sort((a, b) => cmp(a.id, b.id)),
    lanes: [...model.lanes].sort((a, b) => cmp(a.id, b.id)),
    layout: [...model.layout].sort((a, b) => cmp(a.nodeId, b.nodeId)),
  });
}

export function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function cloneModel(model: ProcessModel): ProcessModel {
  return JSON.parse(JSON.stringify(model)) as ProcessModel;
}
