import type { CallToolResult } from '../tools/types.js';

/** Extracts the text of the first content block, failing loudly if it isn't text. */
export function textOf(result: CallToolResult): string {
  const block = result.content?.[0];
  if (!block || block.type !== 'text') {
    throw new Error(`Expected a text content block, got: ${JSON.stringify(block)}`);
  }
  return block.text;
}

/** Builds a Response whose body is JSON, matching UniFi's response shape. */
export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** The payload inside a result's <unifi-data> boundary (results are wrapped as untrusted data). */
export function dataOfText(text: string): string {
  const match = /^<unifi-data>\n([\s\S]*)\n<\/unifi-data>\n/.exec(text);
  if (!match) throw new Error(`Expected a <unifi-data> block, got: ${text.slice(0, 200)}`);
  return match[1];
}

/** The payload inside the <unifi-data> boundary of the first content block. */
export function dataOf(result: CallToolResult): string {
  return dataOfText(textOf(result));
}
