// Canonical JSON: sorted object keys, NFC strings, safe integers only, no NaN/Infinity.
// The same process definition hashes the same way regardless of key order.
import { sha256Hex } from './sha256.js';

export class CanonicalError extends Error {
  constructor(public readonly code: string, message: string, public readonly pointer: string) {
    super(message);
  }
}

function encode(value: unknown, pointer: string, depth: number): string {
  if (depth > 64) throw new CanonicalError('too_deep', 'value nests too deeply', pointer);
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new CanonicalError('non_finite_number', 'NaN and Infinity are not allowed', pointer);
      if (!Number.isSafeInteger(value)) throw new CanonicalError('unsafe_number', 'only safe integers are allowed', pointer);
      return Object.is(value, -0) ? '0' : String(value);
    case 'string':
      return JSON.stringify(value.normalize('NFC'));
    case 'object': {
      if (Array.isArray(value)) {
        return '[' + value.map((item, i) => encode(item, `${pointer}/${i}`, depth + 1)).join(',') + ']';
      }
      const entries = Object.keys(value as Record<string, unknown>)
        .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
        .map((k) => [k.normalize('NFC'), k] as const)
        .sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
      for (let i = 1; i < entries.length; i++) {
        if (entries[i][0] === entries[i - 1][0]) {
          throw new CanonicalError('duplicate_key', `duplicate key after normalization: ${entries[i][0]}`, pointer);
        }
      }
      return (
        '{' +
        entries
          .map(([nk, k]) => JSON.stringify(nk) + ':' + encode((value as Record<string, unknown>)[k], `${pointer}/${nk}`, depth + 1))
          .join(',') +
        '}'
      );
    }
    default:
      throw new CanonicalError('unsupported_type', `unsupported value type ${typeof value}`, pointer);
  }
}

export function canonicalJson(value: unknown): string {
  return encode(value, '', 0);
}

/** Domain-separated SHA-256 of the canonical encoding. */
export function digest(domain: string, value: unknown): string {
  return 'sha256:' + sha256Hex(`workflowarchitect.${domain}.v1\n` + canonicalJson(value));
}
