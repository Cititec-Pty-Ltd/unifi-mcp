/**
 * Cititec hardening: read-only annotations for the Site Manager tools, which
 * upstream declares without any. Kept here (applied once in index.ts) so the
 * upstream tool files stay untouched.
 *
 * The list is explicit on purpose. A tool that arrives from upstream is NOT
 * marked read-only until someone has checked that it only reads and added it
 * here; the test in annotations.test.ts fails until that is done.
 */

import type { Tool } from '@modelcontextprotocol/sdk/types.js';

/** Tools checked to be reads. unifi_query_isp_metrics is a POST on UniFi's API but only filters a read. */
export const READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  'unifi_list_sites',
  'unifi_list_hosts',
  'unifi_get_host',
  'unifi_list_offline',
  'unifi_list_devices',
  'unifi_get_isp_metrics',
  'unifi_query_isp_metrics',
  'unifi_list_sdwan_configs',
  'unifi_get_sdwan_config',
  'unifi_get_sdwan_config_status',
]);

/** Adds readOnlyHint (and openWorldHint, as the network tools have) to a listed tool; others are returned as they are. */
export function withReadOnlyHint(tool: Tool): Tool {
  if (!READ_ONLY_TOOL_NAMES.has(tool.name)) return tool;
  return { ...tool, annotations: { openWorldHint: true, ...tool.annotations, readOnlyHint: true } };
}
