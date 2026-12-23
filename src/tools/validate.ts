/**
 * Cititec hardening: run-time validation of tool arguments. The low-level MCP
 * Server does not check `tools/call` arguments against a tool's inputSchema,
 * so dispatchToolCall calls validateToolArgs before any handler runs (and so
 * before any request is sent). Kept in its own module so merges from upstream
 * stay simple. Dependency-free.
 *
 * Two checks:
 *  1. The subset of JSON Schema the tool schemas here use: type, enum,
 *     minimum, maximum, required, properties and items.
 *  2. ID arguments (which the client puts in URL paths) must look like IDs.
 *
 * Messages name the argument and the rule, and never echo the value (CWE-209).
 */

import type { Tool } from '@modelcontextprotocol/sdk/types.js';

/** Arguments that hold an ID. `hostIds` is an array; the rule applies to each item. */
const ID_KEYS = new Set([
  'id',
  'consoleId',
  'siteId',
  'deviceId',
  'clientId',
  'networkId',
  'wifiBroadcastId',
  'hostId',
  'hostIds',
]);

/** Longest ID accepted. Real ones are far shorter (a console ID is about 110 characters). */
export const MAX_ID_LENGTH = 256;

// "/", "\", "?", "#" and "%" change what a URL path means (or, for "%", can
// hide one of the others behind an encoding); whitespace and control
// characters never appear in a UniFi ID.
const UNSAFE_ID_CHARS = /[/\\?#%\s\u0000-\u001f\u007f]/;

/**
 * Why `value` is not acceptable as an ID, or null when it is. UUIDs, MAC
 * addresses, hex site IDs and the long colon-separated console IDs all pass.
 */
export function idProblem(value: string): string | null {
  if (value === '') return 'must not be empty';
  if (value.length > MAX_ID_LENGTH) return `must be at most ${MAX_ID_LENGTH} characters`;
  if (value === '.' || value === '..') return 'must not be "." or ".."';
  if (UNSAFE_ID_CHARS.test(value)) {
    return 'must not contain "/", "\\", "?", "#", "%", spaces or control characters';
  }
  return null;
}

interface SchemaNode {
  type?: string;
  enum?: readonly unknown[];
  minimum?: number;
  maximum?: number;
  required?: readonly string[];
  properties?: Record<string, SchemaNode>;
  items?: SchemaNode;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function typeProblem(type: string, value: unknown): string | null {
  switch (type) {
    case 'string':
      return typeof value === 'string' ? null : 'must be a string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? null : 'must be a number';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value) ? null : 'must be a whole number';
    case 'boolean':
      return typeof value === 'boolean' ? null : 'must be true or false';
    case 'array':
      return Array.isArray(value) ? null : 'must be a list';
    case 'object':
      return isPlainObject(value) ? null : 'must be an object';
    default:
      return null;
  }
}

function check(schema: SchemaNode, value: unknown, label: string, key: string): string | null {
  if (schema.type) {
    const wrongType = typeProblem(schema.type, value);
    if (wrongType) return `${label} ${wrongType}`;
  }
  if (schema.enum && !schema.enum.includes(value)) {
    return `${label} must be one of: ${schema.enum.map((v) => String(v)).join(', ')}`;
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) return `${label} must be at least ${schema.minimum}`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${label} must be at most ${schema.maximum}`;
  }
  if (typeof value === 'string' && ID_KEYS.has(key)) {
    const badId = idProblem(value);
    if (badId) return `${label} ${badId}`;
  }
  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i++) {
      const problem = check(schema.items, value[i], `${label}[${i}]`, key);
      if (problem) return problem;
    }
  }
  if (isPlainObject(value)) {
    const prefix = label === '' ? '' : `${label}.`;
    for (const name of schema.required ?? []) {
      if (value[name] === undefined || value[name] === null) return `${prefix}${name} is required`;
    }
    for (const [name, child] of Object.entries(schema.properties ?? {})) {
      // hasOwn: an argument object never inherits a value for a declared property.
      if (!Object.hasOwn(value, name) || value[name] === undefined) continue;
      const problem = check(child, value[name], `${prefix}${name}`, name);
      if (problem) return problem;
    }
  }
  return null;
}

/**
 * Checks `args` against the tool's inputSchema and the ID rule. Returns the
 * first problem as a sentence fragment ("limit must be at most 200"), or null
 * when the arguments are acceptable. Properties the schema does not declare
 * are ignored, as before: no handler reads them.
 */
export function validateToolArgs(tool: Tool, args: unknown): string | null {
  if (!isPlainObject(args)) return 'arguments must be an object';
  return check(tool.inputSchema as SchemaNode, args, '', '');
}
