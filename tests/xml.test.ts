import { test } from 'node:test';
import assert from 'node:assert/strict';
import { XmlError, XML_LIMITS, attr, childrenNamed, parseXml } from '../src/core/index.js';

const code = (fn: () => unknown) => {
  try { fn(); } catch (e) { assert.ok(e instanceof XmlError, String(e)); return e.code; }
  assert.fail('expected an XmlError');
};

test('parses namespaces, attributes, text and line numbers', () => {
  const root = parseXml('<?xml version="1.0" encoding="UTF-8"?>\n<a:root xmlns:a="urn:a" xmlns="urn:d" id="1">\n  <child a:x="y">hello &amp; bye</child>\n</a:root>');
  assert.equal(root.ns, 'urn:a');
  assert.equal(root.local, 'root');
  assert.equal(attr(root, 'id'), '1');
  const kids = childrenNamed(root, 'urn:d', 'child');
  assert.equal(kids.length, 1);
  assert.equal(kids[0].text, 'hello & bye');
  assert.equal(attr(kids[0], 'x', 'urn:a'), 'y');
  assert.equal(kids[0].line, 3);
});

test('decodes the five predefined entities and numeric references', () => {
  const r = parseXml('<r v="&lt;&gt;&quot;&apos;">&#65;&#x42;&amp;</r>');
  assert.equal(attr(r, 'v'), '<>"\'');
  assert.equal(r.text, 'AB&');
});

test('CDATA and comments are handled', () => {
  const r = parseXml('<r><!-- note --><![CDATA[a < b]]></r>');
  assert.equal(r.text, 'a < b');
});

test('a DOCTYPE is refused before anything else (no entity expansion)', () => {
  assert.equal(code(() => parseXml('<!DOCTYPE r [<!ENTITY x "boom">]><r>&x;</r>')), 'doctype');
});

test('undeclared named entities are refused', () => {
  assert.equal(code(() => parseXml('<r>&nbsp;</r>')), 'unknown_entity');
});

test('processing instructions other than the declaration are refused', () => {
  assert.equal(code(() => parseXml('<r><?php echo 1 ?></r>')), 'processing_instruction');
});

test('mismatched and unclosed tags are refused', () => {
  assert.equal(code(() => parseXml('<a><b></a></b>')), 'mismatch');
  assert.notEqual(code(() => parseXml('<a><b>')), undefined);
});

test('duplicate attributes are refused', () => {
  assert.equal(code(() => parseXml('<r a="1" a="2"/>')), 'duplicate_attribute');
});

test('unbound prefixes are refused', () => {
  assert.equal(code(() => parseXml('<x:r/>')), 'unbound_prefix');
});

test('depth, element count, size and attribute limits hold', () => {
  const deep = '<a>'.repeat(40) + '</a>'.repeat(40);
  assert.equal(code(() => parseXml(deep)), 'too_deep');
  const many = '<r>' + '<i/>'.repeat(50) + '</r>';
  assert.equal(code(() => parseXml(many, { ...XML_LIMITS, maxElements: 10 })), 'too_many');
  assert.equal(code(() => parseXml('<r>' + 'x'.repeat(200) + '</r>', { ...XML_LIMITS, maxBytes: 100 })), 'too_large');
  const attrs = '<r ' + Array.from({ length: 70 }, (_, i) => `a${i}="1"`).join(' ') + '/>';
  assert.equal(code(() => parseXml(attrs)), 'too_many');
});

test('a non UTF-8 encoding declaration is refused', () => {
  assert.equal(code(() => parseXml('<?xml version="1.0" encoding="ISO-8859-1"?><r/>')), 'encoding');
});

test('a billion-laughs style payload never expands', () => {
  const bomb = '<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;">]><lolz>&lol2;</lolz>';
  assert.equal(code(() => parseXml(bomb)), 'doctype');
});

test('self-closing root and whitespace-only text', () => {
  const r = parseXml('  <r/>  ');
  assert.equal(r.children.length, 0);
  assert.equal(r.text, '');
});
