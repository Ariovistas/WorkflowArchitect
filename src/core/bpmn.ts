// Restricted BPMN 2.0 XML export (plan C08). The matching import is in bpmn-import.ts.
// Guards are kept as plain text in conditionExpression and as the canonical AST in a
// WorkflowArchitect extension element. Variables, lanes and node kinds travel in the
// documented extension namespace below. No scripts, no external references.
import { canonicalJson } from './canonical.js';
import { formatExpr } from './expr.js';
import { assignmentConfig, delayConfig, humanConfig, type ProcessModel } from './model.js';

export const EXTENSION_NS = 'urn:ariovistas:workflowarchitect:bpmn-extension:1';

function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

export function toBpmnXml(model: ProcessModel): string {
  const lines: string[] = [];
  const pid = `Process_${model.id.replace(/[^A-Za-z0-9_]/g, '_')}`;
  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();
  for (const e of model.edges) {
    outgoing.set(e.from, [...(outgoing.get(e.from) ?? []), e.id]);
    incoming.set(e.to, [...(incoming.get(e.to) ?? []), e.id]);
  }
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push(
    '<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI"' +
      ' xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" xmlns:di="http://www.omg.org/spec/DD/20100524/DI"' +
      ` xmlns:wa="${EXTENSION_NS}" id="Definitions_${esc(model.id)}" targetNamespace="${EXTENSION_NS}">`,
  );
  lines.push(`  <bpmn:process id="${esc(pid)}" name="${esc(model.title)}" isExecutable="true">`);
  lines.push('    <bpmn:extensionElements>');
  lines.push(`      <wa:model id="${esc(model.id)}" schemaVersion="${model.schemaVersion}"/>`);
  lines.push('      <wa:variables>');
  for (const v of model.variables) {
    const a = [`name="${esc(v.name)}"`, `type="${v.type}"`];
    if (v.values) a.push(`values="${esc(JSON.stringify(v.values))}"`);
    if (v.maxLength !== undefined) a.push(`maxLength="${v.maxLength}"`);
    if (v.min !== undefined) a.push(`min="${v.min}"`);
    if (v.max !== undefined) a.push(`max="${v.max}"`);
    if (v.input) a.push('input="true"');
    if (v.restricted) a.push('restricted="true"');
    lines.push(`        <wa:variable ${a.join(' ')}/>`);
  }
  lines.push('      </wa:variables>');
  lines.push('    </bpmn:extensionElements>');
  if (model.lanes.length) {
    lines.push(`    <bpmn:laneSet id="LaneSet_${esc(model.id)}">`);
    for (const lane of model.lanes) {
      lines.push(`      <bpmn:lane id="${esc(lane.id)}" name="${esc(lane.name)}">`);
      for (const n of model.nodes.filter((x) => x.laneId === lane.id)) lines.push(`        <bpmn:flowNodeRef>${esc(n.id)}</bpmn:flowNodeRef>`);
      lines.push('      </bpmn:lane>');
    }
    lines.push('    </bpmn:laneSet>');
  }
  for (const n of model.nodes) {
    const tag = {
      start: 'startEvent', end: 'endEvent', human: 'userTask', assignment: 'task', delay: 'task',
      xorSplit: 'exclusiveGateway', xorJoin: 'exclusiveGateway', andSplit: 'parallelGateway', andJoin: 'parallelGateway',
    }[n.kind];
    const def = n.kind === 'xorSplit' ? model.edges.find((e) => e.from === n.id && e.isDefault) : undefined;
    const attrs = [`id="${esc(n.id)}"`, `name="${esc(n.label)}"`];
    if (n.kind.endsWith('Split')) attrs.push('gatewayDirection="Diverging"');
    if (n.kind.endsWith('Join')) attrs.push('gatewayDirection="Converging"');
    if (def) attrs.push(`default="${esc(def.id)}"`);
    lines.push(`    <bpmn:${tag} ${attrs.join(' ')}>`);
    const ext: string[] = [];
    ext.push(`<wa:node kind="${n.kind}"${n.pairId ? ` pairId="${esc(n.pairId)}"` : ''}/>`);
    if (n.kind === 'human') {
      const cfg = humanConfig(n);
      ext.push(`<wa:human role="${esc(cfg.role)}">`);
      for (const f of cfg.form.fields) ext.push(`  <wa:field variable="${esc(f.variable)}" label="${esc(f.label)}" required="${f.required}"/>`);
      ext.push('</wa:human>');
    }
    if (n.kind === 'assignment') {
      for (const a of assignmentConfig(n).assign) {
        ext.push(`<wa:assign target="${esc(a.target)}" text="${esc(formatExpr(a.expr))}">${esc(canonicalJson(a.expr))}</wa:assign>`);
      }
    }
    if (n.kind === 'delay') ext.push(`<wa:delay durationMs="${delayConfig(n).durationMs}"/>`);
    lines.push('      <bpmn:extensionElements>');
    for (const x of ext) lines.push(`        ${x}`);
    lines.push('      </bpmn:extensionElements>');
    for (const e of incoming.get(n.id) ?? []) lines.push(`      <bpmn:incoming>${esc(e)}</bpmn:incoming>`);
    for (const e of outgoing.get(n.id) ?? []) lines.push(`      <bpmn:outgoing>${esc(e)}</bpmn:outgoing>`);
    lines.push(`    </bpmn:${tag}>`);
  }
  for (const e of model.edges) {
    const attrs = `id="${esc(e.id)}" sourceRef="${esc(e.from)}" targetRef="${esc(e.to)}"`;
    if (!e.condition) { lines.push(`    <bpmn:sequenceFlow ${attrs}/>`); continue; }
    lines.push(`    <bpmn:sequenceFlow ${attrs}>`);
    lines.push(`      <bpmn:extensionElements><wa:guard priority="${e.priority ?? 0}">${esc(canonicalJson(e.condition))}</wa:guard></bpmn:extensionElements>`);
    lines.push(`      <bpmn:conditionExpression>${esc(formatExpr(e.condition))}</bpmn:conditionExpression>`);
    lines.push('    </bpmn:sequenceFlow>');
  }
  lines.push('  </bpmn:process>');
  lines.push(`  <bpmndi:BPMNDiagram id="Diagram_${esc(model.id)}">`);
  lines.push(`    <bpmndi:BPMNPlane id="Plane_${esc(model.id)}" bpmnElement="${esc(pid)}">`);
  const boxes = new Map(model.layout.map((l) => [l.nodeId, l]));
  for (const l of model.layout) {
    lines.push(`      <bpmndi:BPMNShape id="Shape_${esc(l.nodeId)}" bpmnElement="${esc(l.nodeId)}"><dc:Bounds x="${l.x}" y="${l.y}" width="${l.width}" height="${l.height}"/></bpmndi:BPMNShape>`);
  }
  for (const e of model.edges) {
    const a = boxes.get(e.from), b = boxes.get(e.to);
    if (!a || !b) continue;
    lines.push(`      <bpmndi:BPMNEdge id="Edge_${esc(e.id)}" bpmnElement="${esc(e.id)}"><di:waypoint x="${a.x + a.width}" y="${a.y + a.height / 2}"/><di:waypoint x="${b.x}" y="${b.y + b.height / 2}"/></bpmndi:BPMNEdge>`);
  }
  lines.push('    </bpmndi:BPMNPlane>');
  lines.push('  </bpmndi:BPMNDiagram>');
  lines.push('</bpmn:definitions>');
  return lines.join('\n') + '\n';
}
