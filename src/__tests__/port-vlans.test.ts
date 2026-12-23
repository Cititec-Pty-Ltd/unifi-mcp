import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchToolCall } from '../tools/index.js';
import { SENSITIVE_NETWORK_TOOLS } from '../tools/network.js';
import { PORT_VLAN_TOOLS, auditVlans, clientLocations, ipInSubnet, switchPorts } from '../tools/port-vlans.js';
import { resetNetworkPrefixCache, resetSiteReferenceCache, runWithCredentials } from '../client.js';
import { routeTemplate } from '../rate-limit.js';
import { dataOf, jsonResponse, textOf } from './test-helpers.js';

// Everything here is made up. Any value containing SECRET must never be returned.
const CONSOLE = 'ABC123:42';
const SITE = '11111111-2222-3333-4444-555555555555';
const SWITCH_ID = '66666666-7777-8888-9999-000000000000';
const CAMERA_NET = '22222222-3333-4444-5555-666666666666';

const NETWORKS = [
  { _id: 'n1', external_id: 'off-1', name: 'Default', purpose: 'corporate', attr_hidden_id: 'LAN', vlan_enabled: false, ip_subnet: '192.0.2.1/25' },
  { _id: 'n30', external_id: CAMERA_NET, name: 'Cameras', purpose: 'corporate', vlan_enabled: true, vlan: 30, ip_subnet: '198.51.100.1/24' },
  { _id: 'n40', external_id: 'off-40', name: 'Phones', purpose: 'vlan-only', vlan_enabled: true, vlan: '40' },
  { _id: 'n50', external_id: 'off-50', name: 'Unused', purpose: 'guest', vlan_enabled: true, vlan: 50, ip_subnet: '203.0.113.1/24' },
  { _id: 'w1', name: 'Internet', purpose: 'wan', x_wan_password: 'SECRET-wan' },
  { _id: 'v1', name: 'VPN', purpose: 'site-vpn', x_ipsec_pre_shared_key: 'SECRET-vpn' },
];
const PROFILES = [
  { _id: 'p1', name: 'Phone port', forward: 'customize', native_networkconf_id: 'n1', tagged_vlan_mgmt: 'custom', excluded_networkconf_ids: ['n30', 'n50'], voice_networkconf_id: 'n40', x_secret: 'SECRET-profile' },
];
const DEVICES = [
  {
    _id: 'd1', external_id: SWITCH_ID, type: 'usw', name: 'Switch A', mac: 'AA:AA:AA:AA:AA:01',
    x_authkey: 'SECRET-auth', x_vwirekey: 'SECRET-vwire', syslog_key: 'SECRET-syslog', guest_token: 'SECRET-guest', brand_new_field: 'SECRET-new',
    port_overrides: [
      { port_idx: 1, name: 'Front door camera', native_networkconf_id: 'n1', forward: 'all' },
      { port_idx: 2, portconf_id: 'p1' },
      { port_idx: 3, native_networkconf_id: 'n30', forward: 'customize', tagged_vlan_mgmt: 'block_all', x_password: 'SECRET-override' },
      { port_idx: 4, forward: 'disabled' },
      { port_idx: 5, native_networkconf_id: '', forward: 'customize', tagged_vlan_mgmt: 'auto' },
    ],
    port_table: [
      { port_idx: 1, name: 'Port 1', up: true, enable: true, speed: 1000, port_poe: true, poe_mode: 'auto', poe_enable: true, poe_power: '3.52', dot1x_secret: 'SECRET-port' },
      { port_idx: 2, name: 'Port 2', up: true, enable: true, speed: 100 },
      { port_idx: 3, name: 'Port 3', up: true, enable: true, speed: 1000 },
      { port_idx: 4, name: 'Port 4', up: false, enable: true, speed: 0 },
      { port_idx: 5, name: 'Port 5', up: false, enable: true },
      { port_idx: 6, name: 'Port 6', up: true, enable: true, speed: 1000, is_uplink: true, op_mode: 'aggregate' },
    ],
  },
  { _id: 'd2', type: 'uap', name: 'AP 1', mac: 'aa:aa:aa:aa:aa:02', is_access_point: true, uplink: { uplink_mac: 'aa:aa:aa:aa:aa:01', uplink_remote_port: 3 }, port_table: [{ port_idx: 1 }] },
  { _id: 'd3', type: 'udm', name: 'Gateway', mac: 'aa:aa:aa:aa:aa:03', port_table: [{ port_idx: 9, name: 'WAN', network_name: 'wan', up: true }] },
];
const CLIENTS = [
  { mac: 'BB:BB:BB:BB:BB:01', name: 'Example cam', hostname: 'cam', ip: '192.0.2.20', is_wired: true, sw_mac: 'aa:aa:aa:aa:aa:01', sw_port: 1, network_id: 'n1', last_seen: 1767225600, x_key: 'SECRET-client' },
  { mac: 'bb:bb:bb:bb:bb:02', unifi_device_info_from_ucore: { product_line: 'unifi-protect', name: 'Lobby', x: 'SECRET-ucore' }, ip: '198.51.100.9', is_wired: true, sw_mac: 'aa:aa:aa:aa:aa:01', sw_port: 3, network_id: 'n30' },
  { mac: 'bb:bb:bb:bb:bb:03', hostname: 'laptop', ip: '192.0.2.200', is_wired: false, ap_mac: 'aa:aa:aa:aa:aa:02', essid: 'Example WiFi', network_id: 'n1' },
  { mac: 'bb:bb:bb:bb:bb:04', hostname: 'printer', ip: '169.254.7.7', is_wired: true, sw_mac: 'cc:cc:cc:cc:cc:cc', sw_port: 8, vlan: 30 },
  { mac: 'bb:bb:bb:bb:bb:05', hostname: 'phone', ip: '10.0.0.5', is_wired: true, sw_mac: 'aa:aa:aa:aa:aa:01', sw_port: 2, network_id: 'n40' },
  { mac: 'bb:bb:bb:bb:bb:06', hostname: 'mystery', is_wired: true },
];
const WIFI = [{ id: 'b1', name: 'Example WiFi', network: { type: 'NATIVE' }, passphrase: 'SECRET-wifi' }];
const DATA = { devices: DEVICES, clients: CLIENTS, networks: NETWORKS, profiles: PROFILES };
const portOf = (n: number) => switchPorts(DATA).find((p) => p.switch === 'Switch A' && p.port === n)!;

describe('switchPorts', () => {
  it('describes a port with its own settings, PoE and client', () => {
    expect(portOf(1)).toEqual({
      switch: 'Switch A',
      switchMac: 'aa:aa:aa:aa:aa:01',
      port: 1,
      name: 'Front door camera',
      up: true,
      enabled: true,
      speedMbps: 1000,
      poe: { mode: 'auto', supplying: true, watts: 3.52 },
      nativeVlan: { vlanId: 1, name: 'Default' },
      taggedVlans: { mode: 'all' },
      clientMacs: ['bb:bb:bb:bb:bb:01'],
      connectedDevices: [],
    });
  });

  it('takes VLANs from the assigned profile, listing allowed networks rather than excluded ones', () => {
    expect(portOf(2)).toMatchObject({
      profile: 'Phone port',
      nativeVlan: { vlanId: 1, name: 'Default' },
      taggedVlans: { mode: 'custom', networks: [{ vlanId: 40, name: 'Phones' }] },
      voiceVlan: { vlanId: 40, name: 'Phones' },
    });
  });

  it('shows an access port, and the UniFi device plugged into it', () => {
    expect(portOf(3)).toMatchObject({
      nativeVlan: { vlanId: 30, name: 'Cameras' },
      taggedVlans: { mode: 'none' },
      connectedDevices: [{ name: 'AP 1', mac: 'aa:aa:aa:aa:aa:02' }],
    });
  });

  describe("checks the port UniFi names for a device against the device's own uplink port", () => {
    const DOWNSTREAM = { name: 'Switch B', mac: 'aa:aa:aa:aa:aa:04' };
    // Switch A: port 3 is up at 1000 Mbps, port 4 is down, port 7 is up with no speed reported.
    const parentPort = (port: number, own: Record<string, unknown>, uplink: Record<string, unknown>) => {
      const switchA = { ...DEVICES[0], port_table: [...DEVICES[0].port_table, { port_idx: 7, name: 'Port 7', up: true }] };
      const switchB = {
        _id: 'd4', type: 'usw', ...DOWNSTREAM,
        uplink: { type: 'wire', uplink_mac: 'aa:aa:aa:aa:aa:01', uplink_remote_port: port, ...uplink },
        port_table: [{ port_idx: 1, up: true, speed: 100 }, { port_idx: 2, up: true, ...own }],
      };
      return switchPorts({ ...DATA, devices: [switchA, switchB] }).find((p) => p.switch === 'Switch A' && p.port === port)!;
    };

    it.each([
      ['the same speed', 3, { is_uplink: true, speed: 1000 }, {}],
      ['the same speed on its uplink port, whatever the uplink record says', 3, { is_uplink: true, speed: 1000 }, { speed: 10000 }],
      ['the same speed in the uplink record, when no port is marked as uplink', 3, {}, { speed: 1000 }],
      ['an unknown speed on the device', 3, { is_uplink: true }, {}],
      ['a speed of 0 on the device', 3, { is_uplink: true, speed: 0 }, {}],
      ['an unknown speed on the parent port', 7, { is_uplink: true, speed: 10000 }, {}],
      ['a wireless uplink at another speed', 3, { is_uplink: true, speed: 10000 }, { type: 'wireless' }],
      ['a wireless uplink and a parent port that is down', 4, { is_uplink: true, speed: 1000 }, { type: 'wireless' }],
    ])('attaches it with %s', (_label, port, own, uplink) => {
      const found = parentPort(port, own, uplink);
      expect(found.connectedDevices).toEqual([DOWNSTREAM]);
      expect(found).not.toHaveProperty('unconfirmedDevices');
    });

    it.each([
      ['a different speed', 3, { is_uplink: true, speed: 10000 }, {}, /1000 Mbps.*10000 Mbps/],
      ['a different speed in the uplink record only', 3, {}, { speed: 10000 }, /1000 Mbps.*10000 Mbps/],
      ['a parent port that is down', 4, { is_uplink: true, speed: 1000 }, {}, /it is down/],
      ['a parent port that is down and an unknown speed', 4, { is_uplink: true }, {}, /it is down/],
    ])('lists it as not confirmed with %s', (_label, port, own, uplink, note) => {
      const found = parentPort(port, own, uplink);
      expect(found.connectedDevices).toEqual([]);
      expect(found.unconfirmedDevices).toEqual([{ ...DOWNSTREAM, note: expect.stringMatching(note) }]);
      expect(found.unconfirmedDevices![0].note).toMatch(/^Port not confirmed/);
    });
  });

  it('shows a disabled port, a port with no native network, and an assumed default', () => {
    expect(portOf(4)).toMatchObject({ up: false, enabled: false, taggedVlans: { mode: 'none' } });
    expect(portOf(4).speedMbps).toBeUndefined();
    expect(portOf(5)).toMatchObject({ nativeVlan: null, taggedVlans: { mode: 'all' } });
    expect(portOf(5).nativeVlanAssumed).toBeUndefined();
    expect(portOf(6)).toMatchObject({
      nativeVlan: { vlanId: 1, name: 'Default' },
      nativeVlanAssumed: true,
      taggedVlans: { mode: 'unknown' },
      isUplink: true,
      operation: 'aggregate',
    });
  });

  it('marks a WAN port without giving it a VLAN, and leaves out single-port access points', () => {
    const ports = switchPorts(DATA);
    expect(ports.find((p) => p.switch === 'Gateway')).toMatchObject({ wan: true });
    expect(ports.find((p) => p.switch === 'Gateway')).not.toHaveProperty('nativeVlan');
    expect(ports.some((p) => p.switch === 'AP 1')).toBe(false);
  });

  it('keeps one device when asked', () => {
    expect(new Set(switchPorts(DATA, SWITCH_ID).map((p) => p.switch))).toEqual(new Set(['Switch A']));
  });

  it('survives records of an unexpected shape', () => {
    const odd = { devices: [null, 1, { port_table: 'x' }, { port_table: [{}, null] }], clients: {}, networks: 'x', profiles: undefined };
    expect(switchPorts(odd)).toEqual([]);
    expect(clientLocations(odd)).toEqual([]);
  });
});

describe('clientLocations', () => {
  it('gives the switch and port of a wired client and the access point and SSID of a wireless one', () => {
    const [cam, , laptop] = clientLocations(DATA);
    expect(cam).toEqual({
      name: 'Example cam',
      mac: 'bb:bb:bb:bb:bb:01',
      ip: '192.0.2.20',
      connection: 'wired',
      vlan: { vlanId: 1, name: 'Default' },
      switch: { name: 'Switch A', mac: 'aa:aa:aa:aa:aa:01', port: 1 },
      lastSeen: '2026-01-01T00:00:00.000Z',
    });
    expect(laptop).toMatchObject({
      connection: 'wireless',
      accessPoint: { name: 'AP 1', mac: 'aa:aa:aa:aa:aa:02' },
      ssid: 'Example WiFi',
    });
    expect(laptop).not.toHaveProperty('switch');
  });

  it('falls back to the VLAN tag, and to null when nothing is known', () => {
    const all = clientLocations(DATA);
    expect(all[3]).toMatchObject({ vlan: { vlanId: 30, name: 'Cameras' }, switch: { name: null, port: 8 } });
    expect(all[5].vlan).toBeNull();
  });

  it.each([
    ['name', 'LAPTOP'],
    ['IP', '192.0.2.200'],
    ['MAC with dashes', 'BB-BB-BB-BB-BB-03'],
  ])('searches by %s', (_label, search) => {
    expect(clientLocations(DATA, search).map((c) => c.name)).toEqual(['laptop']);
  });
});

describe('ipInSubnet', () => {
  it.each([
    ['192.0.2.20', '192.0.2.1/25', true],
    ['192.0.2.128', '192.0.2.1/25', false],
    ['255.255.255.255', '0.0.0.0/0', true],
    ['192.0.2.1', '192.0.2.1/32', true],
    ['10.0.0.256', '10.0.0.1/24', undefined],
    ['2001:db8::1', '192.0.2.1/24', undefined],
    ['192.0.2.1', '192.0.2.1/33', undefined],
  ])('%s in %s: %s', (ip, cidr, expected) => {
    expect(ipInSubnet(ip, cidr)).toBe(expected);
  });
});

describe('auditVlans', () => {
  const audit = auditVlans(DATA, WIFI) as Record<string, { count: number; items: Array<Record<string, unknown>> }>;

  it('flags a camera on the default network but not one on its own VLAN', () => {
    const found = audit.portsOnDefaultNetworkWithCamerasOrAccessControl;
    expect(found.count).toBe(1);
    expect(found.items[0]).toMatchObject({ switch: 'Switch A', port: 1, client: { mac: 'bb:bb:bb:bb:bb:01' }, detectedBy: 'name' });
  });

  it('recognises UniFi Protect and Access devices, but not access points', () => {
    const withLine = (product_line: string) => ({
      ...DATA,
      clients: [{ ...CLIENTS[0], name: 'x', hostname: 'x', unifi_device_info_from_ucore: { product_line } }],
    });
    const count = (line: string) =>
      (auditVlans(withLine(line), WIFI).portsOnDefaultNetworkWithCamerasOrAccessControl as { count: number }).count;
    expect(count('protect')).toBe(1);
    expect(count('unifi-access')).toBe(1);
    expect(count('access-point')).toBe(0);
    expect(count('network')).toBe(0);
  });

  it.each([
    ['another VLAN that is not in the network list', { vlan: 77 }, 1, 0, 0],
    ['a network that is not in the network list', { network_id: 'gone' }, 1, 0, 1],
    ['nothing, on a port that also carries tagged VLANs', {}, 1, 0, 1],
    ['nothing, on a port with only the default network', {}, 7, 1, 0],
  ])('when a camera reports %s', (_label, reported, sw_port, flagged, unknown) => {
    const { network_id: _removed, ...camera } = CLIENTS[0];
    const switchA = {
      ...DEVICES[0],
      port_overrides: [
        ...(DEVICES[0].port_overrides ?? []),
        { port_idx: 7, native_networkconf_id: 'n1', forward: 'customize', tagged_vlan_mgmt: 'block_all' },
      ],
      port_table: [...DEVICES[0].port_table, { port_idx: 7, name: 'Port 7', up: true, enable: true }],
    };
    const result = auditVlans({ ...DATA, devices: [switchA], clients: [{ ...camera, ...reported, sw_port }] }, WIFI);
    expect(result.portsOnDefaultNetworkWithCamerasOrAccessControl).toMatchObject({ count: flagged });
    expect(result.notChecked).toMatchObject({ camerasOrAccessControlWithUnknownNetwork: unknown });
  });

  it('flags networks with no native or voice port and no SSID', () => {
    expect(audit.networksWithNoPortsOrSsids.items.map((n) => n.name)).toEqual(['Unused']);
    const networks = audit.networks as unknown as Array<Record<string, unknown>>;
    expect(networks.find((n) => n.name === 'Default')).toMatchObject({ ssids: ['Example WiFi'], connectedClients: 2 });
    expect(networks.map((n) => n.name)).not.toContain('Internet');
  });

  it('matches an SSID to a network by its official ID', () => {
    const wifi = [{ name: 'Guests', network: { type: 'SPECIFIC', networkId: 'off-50' } }];
    expect((auditVlans(DATA, wifi).networksWithNoPortsOrSsids as { count: number }).count).toBe(0);
  });

  it('flags clients outside their subnet, and counts those it could not check', () => {
    const found = audit.clientsOutsideTheirSubnet;
    expect(found.items.map((i) => (i.client as { name: string }).name)).toEqual(['laptop', 'printer']);
    expect(found.items[1].note).toMatch(/no answer from DHCP/);
    // The phone's network has no subnet in UniFi; the mystery client has no network.
    expect(audit.notChecked).toMatchObject({ clientsWithUnknownNetwork: 1, clientsWithNoSubnetOrIpv4ToCompare: 1 });
  });
});

describe('port and VLAN tools', () => {
  const fetchMock = vi.fn();
  const args = { consoleId: CONSOLE, siteId: SITE };
  const call = (name: string, extra: Record<string, unknown> = {}) =>
    runWithCredentials({ apiKey: 'key-1' }, () => dispatchToolCall(name, { ...args, ...extra }));
  const ok = (data: unknown) => jsonResponse({ meta: { rc: 'ok' }, data });
  let older: (path: string) => Response;
  let hostState: string;

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    resetNetworkPrefixCache();
    resetSiteReferenceCache();
    hostState = 'connected';
    older = (path) =>
      ok(path.endsWith('stat/device') ? DEVICES : path.endsWith('stat/sta') ? CLIENTS : path.endsWith('networkconf') ? NETWORKS : PROFILES);
    fetchMock.mockImplementation(async (url: string) => {
      const path = new URL(url).pathname;
      if (path.startsWith('/v1/hosts/')) {
        return jsonResponse({ data: { id: CONSOLE, lastConnectionStateChange: '2026-01-02T03:04:05Z', reportedState: { state: hostState } } });
      }
      if (path.endsWith('/v1/sites')) return jsonResponse({ data: [{ id: SITE, internalReference: 'default' }] });
      if (path.endsWith('/wifi/broadcasts')) return jsonResponse({ data: WIFI, totalCount: WIFI.length });
      return older(path);
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(PORT_VLAN_TOOLS.map((t) => [t.name]))('%s: GET only, fixed paths, and no unlisted field gets out', async (name) => {
    const result = await call(name);
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).not.toContain('SECRET');
    expect(textOf(result)).not.toMatch(/"(x_|syslog_key|guest_token|brand_new_field)/);

    const base = `/v1/connector/consoles/${encodeURIComponent(CONSOLE)}/proxy/network`;
    const allowed = [
      `${base}/integration/v1/sites`,
      `${base}/integration/v1/sites/${SITE}/wifi/broadcasts`,
      ...['stat/device', 'stat/sta', 'rest/networkconf', 'rest/portconf'].map((e) => `${base}/api/s/default/${e}`),
    ];
    for (const [url, init] of fetchMock.mock.calls as Array<[string, RequestInit]>) {
      expect(init.method).toBe('GET');
      expect(allowed).toContain(new URL(url).pathname);
    }
    expect(SENSITIVE_NETWORK_TOOLS.has(name)).toBe(true);
  });

  it('looks the site up once, then remembers it', async () => {
    await call('unifi_network_list_client_locations');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await call('unifi_network_list_client_locations');
    expect(fetchMock).toHaveBeenCalledTimes(7);
  });

  it('reads further pages of the site list before saying a site is not on the console', async () => {
    const others = Array.from({ length: 200 }, (_, i) => ({ id: `site-${i}`, internalReference: `ref${i}` }));
    const standard = fetchMock.getMockImplementation()!;
    const offsets: Array<string | null> = [];
    fetchMock.mockImplementation(async (url: string) => {
      const { pathname, searchParams } = new URL(url);
      if (!pathname.endsWith('/v1/sites')) return standard(url);
      offsets.push(searchParams.get('offset'));
      const second = searchParams.get('offset') === '200';
      return jsonResponse({ totalCount: 201, data: second ? [{ id: SITE, internalReference: 'default' }] : others });
    });
    expect((await call('unifi_network_list_client_locations')).isError).toBeUndefined();
    expect(textOf(await call('unifi_network_list_client_locations', { siteId: 'other' }))).toMatch(/not on this console/);
    expect(offsets).toEqual(['0', '200', '0', '200']);
  });

  it('pages results', async () => {
    const data = JSON.parse(dataOf(await call('unifi_network_list_switch_ports', { deviceId: SWITCH_ID, offset: 4, limit: 1 })));
    expect(data).toMatchObject({ totalCount: 6, offset: 4, count: 1 });
    expect(data.data[0].port).toBe(5);
  });

  it('refuses bad IDs before any request', async () => {
    for (const [key, value] of [['consoleId', 'a/b'], ['siteId', '..'], ['deviceId', 'a?b']]) {
      const result = await call('unifi_network_list_switch_ports', { [key]: value });
      expect(textOf(result)).toMatch(new RegExp(`Invalid arguments: ${key} must`));
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('says when a site or device ID is not on the console', async () => {
    expect(textOf(await call('unifi_network_list_switch_ports', { siteId: 'other' }))).toMatch(/not on this console/);
    expect(textOf(await call('unifi_network_list_switch_ports', { deviceId: 'other' }))).toMatch(/No device with that deviceId/);
  });

  it.each([
    ['HTTP 403', () => jsonResponse({}, 403), /HTTP 403/],
    ['HTTP 404 on an online console', () => jsonResponse({}, 404), /HTTP 404/],
    ['HTTP 401', () => jsonResponse({}, 401), /HTTP 401/],
    ['a web page', () => new Response('<html>'), /not JSON/],
    ['another form', () => jsonResponse({ data: [] }), /unknown form/],
  ])('says the older API stopped answering on %s', async (_label, response, detail) => {
    older = response;
    const result = await call('unifi_network_audit_vlans');
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("older Network API did not answer as expected");
    expect(textOf(result)).toMatch(detail);
  });

  it('says the console is offline when that is why the older API gave a 404', async () => {
    hostState = 'disconnected';
    older = () => jsonResponse({}, 404);
    expect(textOf(await call('unifi_network_list_switch_ports'))).toMatch(/console offline since 2026-01-02T03:04:05Z/);
  });

  it('does not blame the older API for a server error', async () => {
    older = () => jsonResponse({}, 502);
    const text = textOf(await call('unifi_network_list_switch_ports'));
    expect(text).toMatch(/HTTP 502/);
    expect(text).not.toContain('older Network API did not answer');
  });

  it('logs older API paths without IDs', () => {
    expect(routeTemplate('/v1/connector/consoles/ABC/proxy/network/api/s/abcd1234/rest/portconf')).toBe(
      '/v1/connector/consoles/{param}/proxy/network/api/s/{param}/rest/portconf'
    );
  });
});
