// A small, restricted, namespace-aware XML reader for BPMN import (plan S04 "Interchange / Security").
// It never resolves anything: DOCTYPE, ENTITY declarations, external references and
// processing instructions (other than the leading XML declaration) are rejected outright.
// Only the five predefined entities and numeric character references are decoded.
// Bytes, depth, element count and attribute count are bounded before any mapping happens.

export interface XmlLimits {
  maxBytes: number;
  maxDepth: number;
  maxElements: number;
  maxAttributes: number;
  maxTextLength: number;
}

export const XML_LIMITS: XmlLimits = {
  maxBytes: 2 * 1024 * 1024,
  maxDepth: 32,
  maxElements: 20_000,
  maxAttributes: 64,
  maxTextLength: 64 * 1024,
};

export interface XmlAttr {
  /** namespace URI, '' for unprefixed attributes */
  ns: string;
  local: string;
  /** the name as written, prefix included */
  qname: string;
  value: string;
}

export interface XmlElement {
  ns: string;
  local: string;
  qname: string;
  attrs: XmlAttr[];
  children: XmlElement[];
  text: string;
  line: number;
}

export class XmlError extends Error {
  constructor(public readonly code: string, message: string, public readonly line: number) {
    super(`${message} (line ${line})`);
  }
}

const XMLNS = 'http://www.w3.org/2000/xmlns/';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const NAME = /^[A-Za-z_][A-Za-z0-9_.-]*(?::[A-Za-z_][A-Za-z0-9_.-]*)?$/;

export function attr(el: XmlElement, local: string, ns = ''): string | undefined {
  return el.attrs.find((a) => a.local === local && a.ns === ns)?.value;
}

export function childrenNamed(el: XmlElement, ns: string, local: string): XmlElement[] {
  return el.children.filter((c) => c.ns === ns && c.local === local);
}

function decodeEntities(raw: string, line: number): string {
  if (!raw.includes('&')) return raw;
  return raw.replace(/&([^;&\s]{0,12});?/g, (whole, name: string) => {
    if (!whole.endsWith(';')) throw new XmlError('bad_entity', 'A bare "&" must be written as &amp;', line);
    switch (name) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
    }
    let code = NaN;
    if (/^#x[0-9A-Fa-f]{1,6}$/.test(name)) code = parseInt(name.slice(2), 16);
    else if (/^#[0-9]{1,7}$/.test(name)) code = parseInt(name.slice(1), 10);
    if (!Number.isInteger(code) || code < 0x9 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
      throw new XmlError('unknown_entity', `Entity "&${name};" is not allowed; only the five XML entities and character references are`, line);
    }
    return String.fromCodePoint(code);
  });
}

interface Frame {
  el: XmlElement;
  scope: Map<string, string>;
}

/** Parses a document and returns its root element. Throws XmlError on anything outside the subset. */
export function parseXml(input: string, limits: XmlLimits = XML_LIMITS): XmlElement {
  const bytes = new TextEncoder().encode(input).length;
  if (bytes > limits.maxBytes) throw new XmlError('too_large', `Document is ${bytes} bytes; the limit is ${limits.maxBytes}`, 1);
  let src = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  let i = 0;
  let line = 1;
  const advance = (to: number) => {
    for (let k = i; k < to; k++) if (src.charCodeAt(k) === 10) line++;
    i = to;
  };
  const stack: Frame[] = [];
  let root: XmlElement | null = null;
  let elements = 0;
  let sawContent = false;

  // XML declaration, only at the very start
  if (src.startsWith('<?xml')) {
    const end = src.indexOf('?>');
    if (end < 0) throw new XmlError('syntax', 'Unterminated XML declaration', line);
    const decl = src.slice(0, end);
    if (/encoding\s*=\s*["'](?!utf-8["'])/i.test(decl)) throw new XmlError('encoding', 'Only UTF-8 documents are accepted', line);
    if (/standalone\s*=\s*["']no["']/i.test(decl)) throw new XmlError('standalone', 'Documents that depend on external declarations are rejected', line);
    advance(end + 2);
  }

  const resolve = (scope: Map<string, string>, qname: string, isAttr: boolean): [string, string] => {
    const colon = qname.indexOf(':');
    if (colon < 0) return [isAttr ? '' : scope.get('') ?? '', qname];
    const prefix = qname.slice(0, colon);
    if (prefix === 'xml') return [XML_NS, qname.slice(colon + 1)];
    const ns = scope.get(prefix);
    if (ns === undefined) throw new XmlError('unbound_prefix', `Namespace prefix "${prefix}" is not declared`, line);
    return [ns, qname.slice(colon + 1)];
  };

  while (i < src.length) {
    const lt = src.indexOf('<', i);
    const textEnd = lt < 0 ? src.length : lt;
    if (textEnd > i) {
      const raw = src.slice(i, textEnd);
      if (stack.length) {
        const top = stack[stack.length - 1].el;
        top.text += decodeEntities(raw, line);
        if (top.text.length > limits.maxTextLength) throw new XmlError('too_large', 'Text content is too long', line);
      } else if (raw.trim()) {
        throw new XmlError('syntax', 'Text outside the root element', line);
      }
      advance(textEnd);
    }
    if (lt < 0) break;

    if (src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i + 4);
      if (end < 0) throw new XmlError('syntax', 'Unterminated comment', line);
      advance(end + 3);
      continue;
    }
    if (src.startsWith('<![CDATA[', i)) {
      if (!stack.length) throw new XmlError('syntax', 'CDATA outside the root element', line);
      const end = src.indexOf(']]>', i + 9);
      if (end < 0) throw new XmlError('syntax', 'Unterminated CDATA section', line);
      stack[stack.length - 1].el.text += src.slice(i + 9, end);
      advance(end + 3);
      continue;
    }
    if (src.startsWith('<!', i)) {
      const upper = src.slice(i, i + 10).toUpperCase();
      if (upper.startsWith('<!DOCTYPE')) throw new XmlError('doctype', 'DOCTYPE declarations are not accepted (no DTDs, no entities)', line);
      if (upper.startsWith('<!ENTITY')) throw new XmlError('entity', 'ENTITY declarations are not accepted', line);
      throw new XmlError('syntax', 'Markup declarations are not accepted', line);
    }
    if (src.startsWith('<?', i)) {
      throw new XmlError('processing_instruction', 'Processing instructions (such as xml-stylesheet) are not accepted', line);
    }
    if (src.startsWith('</', i)) {
      const end = src.indexOf('>', i);
      if (end < 0) throw new XmlError('syntax', 'Unterminated end tag', line);
      const qname = src.slice(i + 2, end).trim();
      const frame = stack.pop();
      if (!frame || frame.el.qname !== qname) throw new XmlError('mismatch', `End tag </${qname}> does not match <${frame?.el.qname ?? '?'}>`, line);
      advance(end + 1);
      continue;
    }

    // start tag
    let j = i + 1;
    let quote: string | null = null;
    while (j < src.length) {
      const c = src[j];
      if (quote) { if (c === quote) quote = null; }
      else if (c === '"' || c === "'") quote = c;
      else if (c === '>') break;
      else if (c === '<') throw new XmlError('syntax', 'Unexpected "<" inside a tag', line);
      j++;
    }
    if (j >= src.length) throw new XmlError('syntax', 'Unterminated start tag', line);
    let body = src.slice(i + 1, j);
    const selfClosing = body.endsWith('/');
    if (selfClosing) body = body.slice(0, -1);
    const nameMatch = /^[^\s/]+/.exec(body);
    if (!nameMatch || !NAME.test(nameMatch[0])) throw new XmlError('syntax', 'Bad element name', line);
    const qname = nameMatch[0];
    if (root && !stack.length) throw new XmlError('syntax', 'More than one root element', line);
    if (stack.length + 1 > limits.maxDepth) throw new XmlError('too_deep', `Elements nest deeper than ${limits.maxDepth}`, line);
    if (++elements > limits.maxElements) throw new XmlError('too_many', `More than ${limits.maxElements} elements`, line);

    const rawAttrs: [string, string][] = [];
    const attrRe = /\s+([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/y;
    const rest = body.slice(qname.length);
    let pos = 0;
    while (pos < rest.length) {
      if (/^\s*$/.test(rest.slice(pos))) break;
      attrRe.lastIndex = pos;
      const m = attrRe.exec(rest);
      if (!m) throw new XmlError('syntax', `Malformed attribute in <${qname}>`, line);
      if (!NAME.test(m[1])) throw new XmlError('syntax', `Bad attribute name "${m[1]}"`, line);
      if (rawAttrs.some(([n]) => n === m[1])) throw new XmlError('duplicate_attribute', `Attribute "${m[1]}" appears twice`, line);
      rawAttrs.push([m[1], decodeEntities(m[3] ?? m[4] ?? '', line)]);
      if (rawAttrs.length > limits.maxAttributes) throw new XmlError('too_many', `More than ${limits.maxAttributes} attributes`, line);
      pos = attrRe.lastIndex;
    }

    const parentScope = stack.length ? stack[stack.length - 1].scope : new Map<string, string>();
    const scope = new Map(parentScope);
    for (const [n, v] of rawAttrs) {
      if (n === 'xmlns') scope.set('', v);
      else if (n.startsWith('xmlns:')) {
        if (!v) throw new XmlError('syntax', 'A namespace prefix cannot be bound to an empty name', line);
        scope.set(n.slice(6), v);
      }
    }
    const [ns, local] = resolve(scope, qname, false);
    const attrs: XmlAttr[] = [];
    for (const [n, v] of rawAttrs) {
      if (n === 'xmlns' || n.startsWith('xmlns:')) continue;
      const [ans, alocal] = resolve(scope, n, true);
      if (ans === XMLNS) continue;
      attrs.push({ ns: ans, local: alocal, qname: n, value: v });
    }
    const el: XmlElement = { ns, local, qname, attrs, children: [], text: '', line };
    if (stack.length) stack[stack.length - 1].el.children.push(el);
    else { root = el; sawContent = true; }
    advance(j + 1);
    if (!selfClosing) stack.push({ el, scope });
  }
  if (stack.length) throw new XmlError('syntax', `Element <${stack[stack.length - 1].el.qname}> is not closed`, line);
  if (!root || !sawContent) throw new XmlError('syntax', 'The document has no root element', line);
  src = '';
  return root;
}
