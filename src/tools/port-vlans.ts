/**
 * Cititec: switch port VLANs and client locations, from the console's OLDER
 * Network API (`/api/s/{site}/...`), reached through the same cloud connector.
 * The official Network API has no port VLAN, port name, port profile or client
 * port. Ubiquiti does not document the older API through the connector, so it
 * could stop answering; olderNetworkGet then returns an error that says so.
 *
 * The older API's records hold secrets (device auth keys, SSH and syslog keys,
 * WiFi and VPN passphrases) under names redaction does not know. So nothing
 * here returns a record or a part of one: every result is built field by field
 * from the values read below, and a field nobody listed cannot get out.
 */

import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { getCredentials, networkGet, olderNetworkGet, siteReference } from '../client.js';
import type { UniFiCredentials } from '../types.js';
import type { CallToolResult } from './types.js';
import { errorResult, requireCredentials, textResult } from './shared.js';

// --- Reading untyped records ----------------------------------------------------------------------

type Raw = Record<string, unknown>;

const isObject = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);
const objects = (v: unknown): Raw[] => (Array.isArray(v) ? v.filter(isObject) : []);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);
const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);
/** The older API sends some numbers as strings ("poe_power": "3.52"). */
const num = (v: unknown): number | undefined => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim())) return Number(v);
  return undefined;
};
const macOf = (v: unknown): string | undefined => str(v)?.toLowerCase();
const isoFromSeconds = (v: unknown): string | undefined => {
  const seconds = num(v);
  return seconds && seconds > 0 && seconds < 1e11 ? new Date(seconds * 1000).toISOString() : undefined;
};

// --- Networks -------------------------------------------------------------------------------------

export interface Network {
  /** ID in the older API (ports and clients refer to it). */
  id: string;
  /** ID in the official API (WiFi broadcasts refer to it). */
  officialId?: string;
  name: string;
  vlanId: number | null;
  isDefault: boolean;
  enabled: boolean;
  subnets: string[];
}

/** Purposes that are not a LAN: WANs and VPNs have no ports or SSIDs of their own. */
const NOT_LAN = /^(wan|site-vpn|remote-user-vpn|vpn-client|vpn)/i;

export function lanNetworks(rows: unknown): Network[] {
  const out: Network[] = [];
  for (const row of objects(rows)) {
    const id = str(row._id);
    if (!id || NOT_LAN.test(str(row.purpose) ?? '')) continue;
    const isDefault = str(row.attr_hidden_id) === 'LAN';
    const tag = row.vlan_enabled === false ? undefined : num(row.vlan);
    out.push({
      id,
      officialId: str(row.external_id),
      name: str(row.name) ?? '(unnamed network)',
      vlanId: tag ?? (isDefault ? 1 : null),
      isDefault,
      enabled: row.enabled !== false,
      subnets: [row.ip_subnet, ...(Array.isArray(row.ip_aliases) ? row.ip_aliases : [])]
        .map(str)
        .filter((s): s is string => s !== undefined && parseSubnet(s) !== undefined),
    });
  }
  return out;
}

const vlanLabel = (n: Network) => ({ vlanId: n.vlanId, name: n.name });

// --- IPv4 -----------------------------------------------------------------------------------------

function ipv4ToNumber(ip: string): number | undefined {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!match) return undefined;
  const parts = match.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return undefined;
  return parts.reduce((total, p) => total * 256 + p, 0);
}

function parseSubnet(cidr: string): { base: number; size: number } | undefined {
  const [ip, prefixText] = cidr.split('/');
  const address = ipv4ToNumber(ip ?? '');
  const prefix = /^\d{1,2}$/.test(prefixText ?? '') ? Number(prefixText) : NaN;
  if (address === undefined || !(prefix >= 0 && prefix <= 32)) return undefined;
  const size = 2 ** (32 - prefix);
  return { base: Math.floor(address / size) * size, size };
}

/** Whether an IPv4 address is inside a subnet such as 192.0.2.1/24; undefined when either is not valid IPv4. */
export function ipInSubnet(ip: string, cidr: string): boolean | undefined {
  const address = ipv4ToNumber(ip);
  const subnet = parseSubnet(cidr);
  if (address === undefined || !subnet) return undefined;
  return address >= subnet.base && address < subnet.base + subnet.size;
}

// --- Devices, ports and clients -------------------------------------------------------------------

export interface SiteData {
  devices: unknown;
  clients: unknown;
  networks: unknown;
  profiles: unknown;
}

type TaggedVlans =
  | { mode: 'all' | 'none' | 'unknown' }
  | { mode: 'custom'; networks: Array<{ vlanId: number | null; name: string }> };

interface ConnectedDevice {
  name: string | null;
  mac: string;
}

export interface SwitchPort {
  switch: string | null;
  switchMac: string | null;
  port: number;
  name?: string;
  up?: boolean;
  enabled?: boolean;
  speedMbps?: number;
  poe?: { mode?: string; supplying?: boolean; watts?: number };
  /** Set for a gateway's internet port, which has no VLAN of its own. */
  wan?: true;
  isUplink?: true;
  operation?: string;
  profile?: string;
  nativeVlan?: { vlanId: number | null; name: string } | null;
  /** True when UniFi reported no native network and the default one is assumed. */
  nativeVlanAssumed?: true;
  taggedVlans?: TaggedVlans;
  voiceVlan?: { vlanId: number | null; name: string };
  clientMacs: string[];
  connectedDevices: ConnectedDevice[];
  /** Devices UniFi names this port for, but whose own uplink port shows it is another one. */
  unconfirmedDevices?: Array<ConnectedDevice & { note: string }>;
}

export interface ClientLocation {
  name: string | null;
  mac: string | null;
  ip: string | null;
  connection: 'wired' | 'wireless';
  vlan: { vlanId: number | null; name: string | null } | null;
  switch?: { name: string | null; mac: string; port: number | null };
  accessPoint?: { name: string | null; mac: string };
  ssid?: string;
  lastSeen: string | null;
}

const deviceName = (d: Raw): string | undefined => str(d.name) ?? str(d.hostname) ?? str(d.model);

function deviceNames(devices: unknown): Map<string, string> {
  const names = new Map<string, string>();
  for (const d of objects(devices)) {
    const mac = macOf(d.mac);
    const name = deviceName(d);
    if (mac && name) names.set(mac, name);
  }
  return names;
}

const portKey = (mac: string, port: number) => `${mac}#${port}`;

function push<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function taggedVlans(setting: (key: string) => unknown, native: Network | undefined, networks: Network[]): TaggedVlans {
  const forward = str(setting('forward'));
  if (forward === 'all') return { mode: 'all' };
  if (forward === 'native' || forward === 'disabled') return { mode: 'none' };
  switch (str(setting('tagged_vlan_mgmt'))) {
    case 'auto':
      return { mode: 'all' };
    case 'block_all':
      return { mode: 'none' };
    case 'custom': {
      // UniFi stores the networks a port does NOT carry.
      const excluded = setting('excluded_networkconf_ids');
      if (!Array.isArray(excluded)) return { mode: 'unknown' };
      return {
        mode: 'custom',
        networks: networks.filter((n) => n.id !== native?.id && !excluded.includes(n.id)).map(vlanLabel),
      };
    }
    default:
      return { mode: 'unknown' };
  }
}

/**
 * Why a device cannot be on the parent port UniFi names, or undefined when nothing speaks against it.
 * UniFi can name the wrong port when two switches have more than one link. Both ends of a cable run at one speed.
 */
function wrongPortReason(device: Raw, uplink: Raw, parentPort: Raw | undefined): string | undefined {
  if (!parentPort || str(uplink.type) === 'wireless') return undefined;
  if (parentPort.up === false) return 'Port not confirmed: UniFi names this port, but it is down.';
  const ownPort = objects(device.port_table).find((p) => p.is_uplink === true) ?? uplink;
  const [here, own] = [num(parentPort.speed) ?? 0, num(ownPort.speed) ?? 0];
  if (here <= 0 || own <= 0 || here === own) return undefined;
  return `Port not confirmed: UniFi names this port, but it runs at ${here} Mbps and the device's uplink at ${own} Mbps.`;
}

/** Every port of every switch, gateway and multi-port access point on a site. `deviceId` keeps one device. */
export function switchPorts(data: SiteData, deviceId?: string): SwitchPort[] {
  const networks = lanNetworks(data.networks);
  const networkById = new Map(networks.map((n) => [n.id, n]));
  const defaultNetwork = networks.find((n) => n.isDefault);
  const profileById = new Map(objects(data.profiles).flatMap((p) => (str(p._id) ? [[str(p._id)!, p] as const] : [])));
  const devices = objects(data.devices);

  const clientsByPort = new Map<string, string[]>();
  for (const c of objects(data.clients)) {
    const [client, sw, port] = [macOf(c.mac), macOf(c.sw_mac), num(c.sw_port)];
    if (c.is_wired === true && client && sw && port !== undefined) push(clientsByPort, portKey(sw, port), client);
  }
  const parentPorts = new Map<string, Raw>();
  for (const d of devices) {
    const mac = macOf(d.mac);
    for (const p of objects(d.port_table)) {
      const port = num(p.port_idx);
      if (mac && port !== undefined) parentPorts.set(portKey(mac, port), p);
    }
  }
  const devicesByPort = new Map<string, ConnectedDevice[]>();
  const unconfirmedByPort = new Map<string, Array<ConnectedDevice & { note: string }>>();
  for (const d of devices) {
    const uplink = isObject(d.uplink) ? d.uplink : {};
    const [mac, sw, port] = [macOf(d.mac), macOf(uplink.uplink_mac), num(uplink.uplink_remote_port)];
    if (!mac || !sw || port === undefined) continue;
    const key = portKey(sw, port);
    const device = { name: deviceName(d) ?? null, mac };
    const note = wrongPortReason(d, uplink, parentPorts.get(key));
    if (note) push(unconfirmedByPort, key, { ...device, note });
    else push(devicesByPort, key, device);
  }

  const out: SwitchPort[] = [];
  for (const d of devices) {
    if (deviceId !== undefined && str(d.external_id) !== deviceId && str(d._id) !== deviceId) continue;
    const ports = objects(d.port_table);
    // An access point's single port is its own uplink; in-wall models have switch ports worth listing.
    if ((d.type === 'uap' || d.is_access_point === true) && ports.length < 2) continue;
    const mac = macOf(d.mac);
    const overrides = new Map(objects(d.port_overrides).map((o) => [num(o.port_idx), o]));

    for (const p of ports) {
      const port = num(p.port_idx);
      if (port === undefined) continue;
      const override = overrides.get(port) ?? {};
      const profile = profileById.get(str(override.portconf_id) ?? str(p.portconf_id) ?? '');
      // An assigned profile decides the port's settings; otherwise its own override, then what the port reports.
      const setting = (key: string): unknown => profile?.[key] ?? override[key] ?? p[key];

      const entry: SwitchPort = {
        switch: deviceName(d) ?? null,
        switchMac: mac ?? null,
        port,
        name: str(override.name) ?? str(p.name),
        up: bool(p.up),
        enabled: str(setting('forward')) === 'disabled' ? false : bool(p.enable),
        speedMbps: p.up === true ? num(p.speed) : undefined,
        clientMacs: (mac && clientsByPort.get(portKey(mac, port))) || [],
        connectedDevices: (mac && devicesByPort.get(portKey(mac, port))) || [],
      };
      const unconfirmed = mac && unconfirmedByPort.get(portKey(mac, port));
      if (unconfirmed) entry.unconfirmedDevices = unconfirmed;
      if (p.port_poe === true) {
        entry.poe = { mode: str(setting('poe_mode')), supplying: bool(p.poe_enable), watts: num(p.poe_power) };
      }
      if (p.is_uplink === true) entry.isUplink = true;
      const operation = str(setting('op_mode'));
      if (operation && operation !== 'switch') entry.operation = operation;
      if (profile) entry.profile = str(profile.name);

      if (/^wan/i.test(str(p.network_name) ?? '')) {
        entry.wan = true;
      } else {
        const nativeId = setting('native_networkconf_id');
        let native: Network | undefined;
        if (typeof nativeId === 'string') {
          native = networkById.get(nativeId.trim());
        } else if (defaultNetwork) {
          native = defaultNetwork;
          entry.nativeVlanAssumed = true;
        }
        entry.nativeVlan = native ? vlanLabel(native) : null;
        entry.taggedVlans = taggedVlans(setting, native, networks);
        const voice = networkById.get(str(setting('voice_networkconf_id')) ?? '');
        if (voice) entry.voiceVlan = vlanLabel(voice);
      }
      out.push(entry);
    }
  }
  return out;
}

function clientName(c: Raw): string | undefined {
  const unifiDevice = isObject(c.unifi_device_info_from_ucore) ? c.unifi_device_info_from_ucore : {};
  return str(c.name) ?? str(unifiDevice.name) ?? str(c.hostname);
}

/** The network a client is on, by network ID, else by VLAN tag when only one network has it. */
function clientNetwork(c: Raw, networks: Network[]): Network | undefined {
  const id = str(c.network_id);
  const byId = id ? networks.find((n) => n.id === id) : undefined;
  if (byId) return byId;
  const tag = num(c.vlan);
  const byTag = tag === undefined ? [] : networks.filter((n) => n.vlanId === tag);
  return byTag.length === 1 ? byTag[0] : undefined;
}

function clientLocation(c: Raw, networks: Network[], names: Map<string, string>): ClientLocation {
  const wired = c.is_wired === true;
  const network = clientNetwork(c, networks);
  const tag = num(c.vlan);
  const networkName = str(c.network);
  const entry: ClientLocation = {
    name: clientName(c) ?? null,
    mac: macOf(c.mac) ?? null,
    ip: str(c.ip) ?? null,
    connection: wired ? 'wired' : 'wireless',
    vlan: network
      ? vlanLabel(network)
      : tag !== undefined || networkName
        ? { vlanId: tag ?? null, name: networkName ?? null }
        : null,
    lastSeen: isoFromSeconds(c.last_seen) ?? null,
  };
  const [sw, ap] = [macOf(c.sw_mac), macOf(c.ap_mac)];
  if (wired && sw) entry.switch = { name: names.get(sw) ?? null, mac: sw, port: num(c.sw_port) ?? null };
  if (!wired && ap) entry.accessPoint = { name: names.get(ap) ?? null, mac: ap };
  if (!wired) entry.ssid = str(c.essid);
  return entry;
}

/** Where every connected client is. `search` matches part of a name, MAC or IP address. */
export function clientLocations(data: Pick<SiteData, 'devices' | 'clients' | 'networks'>, search?: string): ClientLocation[] {
  const networks = lanNetworks(data.networks);
  const names = deviceNames(data.devices);
  const all = objects(data.clients).map((c) => clientLocation(c, networks, names));
  const wanted = search?.trim().toLowerCase();
  if (!wanted) return all;
  // A MAC typed with dashes still matches.
  const wantedMac = wanted.replace(/-/g, ':');
  return all.filter(
    (c) => c.name?.toLowerCase().includes(wanted) || c.ip?.includes(wanted) || c.mac?.includes(wantedMac)
  );
}

// --- Audit ----------------------------------------------------------------------------------------

const CAMERA_MAKERS = /hikvision|dahua|hanwha|axis communications|vivotek|mobotix|reolink|amcrest|uniview|avigilon/i;
const SECURITY_NAMES = /\b(camera|cam|cctv|nvr|dvr|doorbell|intercom|door (hub|reader|controller)|access (hub|reader|controller))\b/i;

/** Why a client looks like a camera or access control device, or undefined when it does not. */
function securityDeviceReason(c: Raw): string | undefined {
  const unifiDevice = isObject(c.unifi_device_info_from_ucore) ? c.unifi_device_info_from_ucore : {};
  const line = str(unifiDevice.product_line)?.toLowerCase();
  if (line && /(^|[^a-z])protect$/.test(line)) return 'UniFi Protect device';
  if (line && /(^|[^a-z])access$/.test(line)) return 'UniFi Access device';
  if (CAMERA_MAKERS.test(str(c.oui) ?? '')) return 'made by a camera manufacturer';
  if (SECURITY_NAMES.test(clientName(c) ?? '')) return 'name';
  return undefined;
}

/**
 * Whether a client is on the default network; undefined when that cannot be told.
 * What the client reports wins over its port: a camera can sit on a tagged VLAN behind a default-network port.
 */
function onDefaultNetwork(
  c: Raw,
  network: Network | undefined,
  port: SwitchPort,
  defaultNetwork: Network
): boolean | undefined {
  if (network) return network.isDefault;
  const tag = num(c.vlan);
  // A tag matching the default network only gets here when another network shares it.
  if (tag) return tag === defaultNetwork.vlanId ? undefined : false;
  if (str(c.network_id) || str(c.network)) return undefined;
  // Nothing reported: the port settles it only when it carries a single VLAN.
  if (port.taggedVlans?.mode !== 'none') return undefined;
  return port.nativeVlan?.vlanId === defaultNetwork.vlanId && port.nativeVlan.name === defaultNetwork.name;
}

const MAX_FINDINGS = 100;
const findings = <T>(items: T[]) => ({ count: items.length, items: items.slice(0, MAX_FINDINGS) });

/** `wifi` is the official API's WiFi broadcast list; it refers to networks by official ID. */
export function auditVlans(data: SiteData, wifi: unknown): Record<string, unknown> {
  const networks = lanNetworks(data.networks);
  const names = deviceNames(data.devices);
  const ports = switchPorts(data);
  const clients = objects(data.clients);
  const defaultNetwork = networks.find((n) => n.isDefault);
  const portByKey = new Map(ports.map((p) => [portKey(p.switchMac ?? '', p.port), p]));

  const ssidsByNetwork = new Map<string, string[]>();
  for (const b of objects(wifi)) {
    const ref = isObject(b.network) ? b.network : {};
    const network =
      ref.type === 'NATIVE' ? defaultNetwork : networks.find((n) => n.officialId && n.officialId === str(ref.networkId));
    if (network) push(ssidsByNetwork, network.id, str(b.name) ?? '(unnamed)');
  }

  const securityOnDefault: object[] = [];
  const wrongSubnet: object[] = [];
  const clientCount = new Map<string, number>();
  let networkUnknown = 0;
  let securityNetworkUnknown = 0;
  let subnetNotChecked = 0;

  for (const c of clients) {
    const where = clientLocation(c, networks, names);
    const network = clientNetwork(c, networks);
    if (network) clientCount.set(network.id, (clientCount.get(network.id) ?? 0) + 1);
    else networkUnknown++;

    const port = where.switch ? portByKey.get(portKey(where.switch.mac, where.switch.port ?? -1)) : undefined;
    const reason = securityDeviceReason(c);
    if (reason && port && defaultNetwork) {
      const onDefault = onDefaultNetwork(c, network, port, defaultNetwork);
      if (onDefault === undefined) securityNetworkUnknown++;
      if (onDefault) {
        securityOnDefault.push({
          switch: port.switch,
          port: port.port,
          portName: port.name,
          client: { name: where.name, mac: where.mac, ip: where.ip },
          detectedBy: reason,
        });
      }
    }

    if (network) {
      const fits = where.ip ? network.subnets.map((s) => ipInSubnet(where.ip!, s)) : [];
      if (fits.length === 0 || fits.every((f) => f === undefined)) {
        subnetNotChecked++;
      } else if (!fits.includes(true)) {
        wrongSubnet.push({
          client: where,
          expectedSubnets: network.subnets,
          ...(where.ip!.startsWith('169.254.') ? { note: 'Self-assigned address: the client got no answer from DHCP.' } : {}),
        });
      }
    }
  }

  // Compared on VLAN and name together: a site can have two networks with no VLAN ID.
  const same = (v: { vlanId: number | null; name: string } | null | undefined, n: Network) =>
    v?.vlanId === n.vlanId && v.name === n.name;
  const usage = networks.map((n) => ({
    ...vlanLabel(n),
    isDefault: n.isDefault,
    enabled: n.enabled,
    subnets: n.subnets,
    nativePorts: ports.filter((p) => same(p.nativeVlan, n) || same(p.voiceVlan, n)).length,
    selectedAsTaggedOnPorts: ports.filter(
      (p) => p.taggedVlans?.mode === 'custom' && p.taggedVlans.networks.some((t) => same(t, n))
    ).length,
    ssids: ssidsByNetwork.get(n.id) ?? [],
    connectedClients: clientCount.get(n.id) ?? 0,
  }));

  return {
    networks: usage,
    portsOnDefaultNetworkWithCamerasOrAccessControl: findings(securityOnDefault),
    networksWithNoPortsOrSsids: findings(usage.filter((n) => n.nativePorts === 0 && n.ssids.length === 0)),
    clientsOutsideTheirSubnet: findings(wrongSubnet),
    notChecked: {
      clientsWithUnknownNetwork: networkUnknown,
      camerasOrAccessControlWithUnknownNetwork: securityNetworkUnknown,
      clientsWithNoSubnetOrIpv4ToCompare: subnetNotChecked,
      portsWithNoNativeNetworkReported: ports.filter((p) => p.nativeVlanAssumed).length,
      ...(defaultNetwork ? {} : { defaultNetwork: 'No default network was found, so the camera check did not run.' }),
    },
    notes: [
      'Only clients connected now are checked.',
      'Cameras and access control are recognised by UniFi product line, manufacturer or name, so others can be missed.',
      'A network with no native ports or SSIDs can still be in use on trunk ports that carry all VLANs (see connectedClients).',
      `Each list shows at most ${MAX_FINDINGS} items; count is the full number.`,
    ],
  };
}

// --- Tools ----------------------------------------------------------------------------------------

const NOTE =
  " Read-only. Uses the console's older Network API through the UniFi cloud connector, which Ubiquiti does not document, so it could stop working; the tool then says so. The console must be online and owned by the key's UI.com account. PII-bearing - admin-gated.";

const SITE_IDS = {
  consoleId: { type: 'string', description: 'Console (host) ID, as returned in id by unifi_list_hosts.' },
  siteId: { type: 'string', description: 'Local Network site ID (UUID) from unifi_network_list_sites.' },
} as const;

const DEFAULT_LIMIT = 100;
const PAGING = {
  offset: { type: 'integer', minimum: 0, description: 'Number of items to skip (default 0).' },
  limit: { type: 'integer', minimum: 1, maximum: 200, description: `Items to return, 1-200 (default ${DEFAULT_LIMIT}).` },
} as const;

const annotations = { readOnlyHint: true, openWorldHint: true };

export const PORT_VLAN_TOOLS: Tool[] = [
  {
    name: 'unifi_network_list_switch_ports',
    description:
      'List switch ports on a site and the VLAN each is on: port number, name, up or down, speed, PoE, native VLAN (ID and name), tagged VLANs, port profile, MACs of the clients on it and UniFi devices plugged into it. unconfirmedDevices lists devices UniFi names the port for although it is down or at another speed than their uplink, so their real port is not known. nativeVlanAssumed means UniFi reported no native network, so the default one is shown. Give deviceId for one switch. 4 or 5 of the 100 requests/minute per console.' +
      NOTE,
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_IDS,
        deviceId: { type: 'string', description: 'Only this device: ID (UUID) from unifi_network_list_devices.' },
        ...PAGING,
      },
      required: ['consoleId', 'siteId'],
    },
    annotations,
  },
  {
    name: 'unifi_network_list_client_locations',
    description:
      'Find where connected clients are: name, MAC, IP, VLAN, and the switch and port (wired) or access point and SSID (wireless), with last seen. Use search for one client by part of its name, MAC or IP. Clients that are not connected now are not listed. 3 or 4 of the 100 requests/minute per console.' +
      NOTE,
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_IDS,
        search: { type: 'string', description: 'Part of a client name, MAC address or IP address.' },
        ...PAGING,
      },
      required: ['consoleId', 'siteId'],
    },
    annotations,
  },
  {
    name: 'unifi_network_audit_vlans',
    description:
      "Check a site's VLANs. Flags cameras and access control devices on ports in the default network, networks with no ports or SSIDs, and clients whose IP address is outside their VLAN's subnet. Also shows how each network is used and what could not be checked. 5 or 6 of the 100 requests/minute per console." +
      NOTE,
    inputSchema: { type: 'object', properties: { ...SITE_IDS }, required: ['consoleId', 'siteId'] },
    annotations,
  },
];

const TOOL_NAMES = new Set(PORT_VLAN_TOOLS.map((t) => t.name));
export function isPortVlanTool(name: string): boolean {
  return TOOL_NAMES.has(name);
}

function page<T>(items: T[], args: Record<string, unknown>): Record<string, unknown> {
  const offset = typeof args.offset === 'number' ? args.offset : 0;
  const limit = typeof args.limit === 'number' ? args.limit : DEFAULT_LIMIT;
  const data = items.slice(offset, offset + limit);
  return { totalCount: items.length, offset, count: data.length, data };
}

function requireId(args: Record<string, unknown>, key: string): string {
  const value = str(args[key]);
  if (!value) throw new Error(`${key} is required`);
  return value;
}

/** All SSIDs of a site from the official API; throws when they do not fit in one page, as the audit would then be wrong. */
async function wifiBroadcasts(creds: UniFiCredentials, consoleId: string, siteId: string): Promise<unknown[]> {
  const res = await networkGet<Raw>(creds, consoleId, `/v1/sites/${encodeURIComponent(siteId)}/wifi/broadcasts`, {
    limit: 200,
  });
  if (!Array.isArray(res?.data)) throw new Error('UniFi returned no WiFi broadcast list, so the audit was not run');
  if ((num(res.totalCount) ?? 0) > res.data.length) {
    throw new Error('This site has more than 200 WiFi broadcasts, which the audit does not support');
  }
  return res.data;
}

export async function handlePortVlanTool(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  if (!isPortVlanTool(name)) return errorResult(`Unknown tool: ${name}`);
  const creds = getCredentials();
  const missing = requireCredentials(creds);
  if (missing) return missing;

  try {
    const consoleId = requireId(args, 'consoleId');
    const siteId = requireId(args, 'siteId');
    const site = await siteReference(creds!, consoleId, siteId);
    const read = (endpoint: Parameters<typeof olderNetworkGet>[3]) => olderNetworkGet(creds!, consoleId, site, endpoint);

    if (name === 'unifi_network_list_client_locations') {
      const [devices, clients, networks] = await Promise.all([
        read('stat/device'),
        read('stat/sta'),
        read('rest/networkconf'),
      ]);
      return textResult(page(clientLocations({ devices, clients, networks }, str(args.search)), args));
    }

    const [devices, clients, networks, profiles, wifi] = await Promise.all([
      read('stat/device'),
      read('stat/sta'),
      read('rest/networkconf'),
      read('rest/portconf'),
      name === 'unifi_network_audit_vlans' ? wifiBroadcasts(creds!, consoleId, siteId) : undefined,
    ]);
    const data: SiteData = { devices, clients, networks, profiles };
    if (name === 'unifi_network_audit_vlans') return textResult(auditVlans(data, wifi));
    const ports = switchPorts(data, str(args.deviceId));
    if (str(args.deviceId) && ports.length === 0) {
      return errorResult('No device with that deviceId and switch ports is on this site; use an ID from unifi_network_list_devices');
    }
    return textResult(page(ports, args));
  } catch (err) {
    return errorResult((err as Error).message);
  }
}
