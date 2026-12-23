import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { getCredentials, getHost, hostOnline, listAllHosts, listHosts } from '../client.js';
import type { UniFiHost } from '../types.js';
import type { CallToolResult } from './types.js';
import { PAGE_PARAMS_PROPERTIES, errorResult, requireCredentials, textResult } from './shared.js';

export const HOST_TOOLS: Tool[] = [
  {
    name: 'unifi_list_hosts',
    description:
      'List every host (UniFi console or network-server application) associated with this API key\'s UI.com account. Includes hardware ID, current IP address, ownership/block status, and registration/backup timestamps.',
    inputSchema: {
      type: 'object',
      properties: { ...PAGE_PARAMS_PROPERTIES },
    },
  },
  {
    name: 'unifi_get_host',
    description: 'Get detailed information about a single host by ID (as returned by unifi_list_hosts).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Host ID.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'unifi_list_offline',
    description:
      'List the consoles that are offline (not connected to UniFi\'s cloud) and since when: name, model, state, offlineSince, latestBackupTime and last public IP, most recent first. onlineWithSameName lists online consoles that have the same name, which often means the offline one was replaced; check they belong to the same client. Works while a console is offline, unlike the unifi_network_* tools. For offline switches and access points on an online console, use unifi_network_list_devices.',
    inputSchema: { type: 'object', properties: {} },
  },
];

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined);

function hostName(host: UniFiHost): string | undefined {
  return text(host.reportedState?.name) ?? text(host.reportedState?.hostname);
}

function hostModel(host: UniFiHost): string | undefined {
  const hardware = host.reportedState?.hardware as Record<string, unknown> | undefined;
  return text(hardware?.name) ?? text(hardware?.shortname);
}

/** What unifi_list_offline returns for a list of hosts. Built field by field: host records also hold account and configuration data. */
export function offlineReport(hosts: UniFiHost[], complete: boolean): Record<string, unknown> {
  const nameKey = (host: UniFiHost) => hostName(host)?.toLowerCase();
  const describe = (host: UniFiHost) => ({
    id: host.id,
    name: hostName(host) ?? null,
    model: hostModel(host) ?? null,
    state: text(host.reportedState?.state) ?? null,
  });
  const online = hosts.filter((h) => hostOnline(h) === true);
  const offline = hosts.filter((h) => hostOnline(h) === false);
  const unknown = hosts.filter((h) => hostOnline(h) === undefined);
  const since = (host: UniFiHost) => Date.parse(host.lastConnectionStateChange ?? '') || 0;

  return {
    totalConsoles: hosts.length,
    onlineCount: online.length,
    offlineCount: offline.length,
    offline: [...offline]
      .sort((a, b) => since(b) - since(a))
      .map((host) => ({
        ...describe(host),
        offlineSince: host.lastConnectionStateChange ?? null,
        latestBackupTime: host.latestBackupTime ?? null,
        publicIp: host.ipAddress ?? null,
        onlineWithSameName: online
          .filter((o) => nameKey(o) !== undefined && nameKey(o) === nameKey(host))
          .map((o) => ({ ...describe(o), onlineSince: o.lastConnectionStateChange ?? null })),
      })),
    // Not counted as offline: UniFi reported no connection state for these.
    stateNotReported: unknown.map(describe),
    ...(complete ? {} : { warning: 'The host list was longer than this tool reads, so some consoles are missing.' }),
  };
}

const TOOL_NAMES = new Set(HOST_TOOLS.map((t) => t.name));
export function isHostTool(name: string): boolean {
  return TOOL_NAMES.has(name);
}

export async function handleHostTool(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  const creds = getCredentials();
  const missing = requireCredentials(creds);
  if (missing) return missing;

  try {
    if (name === 'unifi_list_hosts') {
      return textResult(
        await listHosts(creds!, {
          pageSize: args.pageSize as number | undefined,
          nextToken: args.nextToken as string | undefined,
        })
      );
    }

    if (name === 'unifi_get_host') {
      return textResult(await getHost(creds!, args.id as string));
    }

    if (name === 'unifi_list_offline') {
      const { hosts, complete } = await listAllHosts(creds!);
      return textResult(offlineReport(hosts, complete));
    }

    return errorResult(`Unknown tool: ${name}`);
  } catch (err) {
    return errorResult((err as Error).message);
  }
}
