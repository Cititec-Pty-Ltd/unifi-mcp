import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NETWORK_TOOLS, SENSITIVE_NETWORK_TOOLS, handleNetworkTool } from '../tools/network.js';
import { handleHostTool } from '../tools/hosts.js';
import { resetHostOwnershipCache, resetNetworkPrefixCache, runWithCredentials } from '../client.js';
import { dataOf, jsonResponse, textOf } from './test-helpers.js';

const CONSOLE = 'ABC123:42';
const SITE = '11111111-2222-3333-4444-555555555555';
const DEVICE = '66666666-7777-8888-9999-000000000000';
const NETWORK = '22222222-3333-4444-5555-666666666666';
const WIFI = '33333333-4444-5555-6666-777777777777';

describe('handleNetworkTool', () => {
  const fetchMock = vi.fn();
  const creds = { apiKey: 'key-1' };

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    resetNetworkPrefixCache();
    resetHostOwnershipCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('remembers the working prefix per console, so later calls make one request', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'not found' }, 404));
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [] }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [] }));

    await runWithCredentials(creds, () => handleNetworkTool('unifi_network_list_sites', { consoleId: CONSOLE }));
    await runWithCredentials(creds, () => handleNetworkTool('unifi_network_list_sites', { consoleId: CONSOLE }));

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(new URL(fetchMock.mock.calls[2][0] as string).pathname).toBe(
      `/v1/connector/consoles/${encodeURIComponent(CONSOLE)}/network/integration/v1/sites`
    );
  });

  it('treats a 404 on the remembered prefix as not found, without trying the other prefix', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [] }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'not found' }, 404));
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: { id: CONSOLE, reportedState: { state: 'connected' } } }));

    await runWithCredentials(creds, () => handleNetworkTool('unifi_network_list_sites', { consoleId: CONSOLE }));
    const result = await runWithCredentials(creds, () =>
      handleNetworkTool('unifi_network_get_device', { consoleId: CONSOLE, siteId: SITE, deviceId: DEVICE })
    );

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/HTTP 404/);
    // The list, the device, then one look at the console's state.
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(new URL(fetchMock.mock.calls[2][0] as string).pathname).toBe(`/v1/hosts/${encodeURIComponent(CONSOLE)}`);
  });

  it('does not share a remembered prefix between consoles', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [] }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'not found' }, 404));
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [] }));

    await runWithCredentials(creds, () => handleNetworkTool('unifi_network_list_sites', { consoleId: CONSOLE }));
    const result = await runWithCredentials(creds, () =>
      handleNetworkTool('unifi_network_list_sites', { consoleId: 'OTHER:1' })
    );

    expect(result.isError).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('lists console sites with GET through the connector proxy path', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [{ id: SITE, name: 'Default' }], totalCount: 1 }));

    const result = await runWithCredentials(creds, () =>
      handleNetworkTool('unifi_network_list_sites', { consoleId: CONSOLE })
    );

    expect(result.isError).toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new URL(url).pathname).toBe(
      `/v1/connector/consoles/${encodeURIComponent(CONSOLE)}/proxy/network/integration/v1/sites`
    );
    expect(init.method).toBe('GET');
    expect(JSON.parse(dataOf(result)).data[0].id).toBe(SITE);
  });

  it('falls back to the path without /proxy/ when the first form returns 404', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'not found' }, 404));
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [] }));

    const result = await runWithCredentials(creds, () =>
      handleNetworkTool('unifi_network_list_sites', { consoleId: CONSOLE })
    );

    expect(result.isError).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(new URL(fetchMock.mock.calls[1][0] as string).pathname).toBe(
      `/v1/connector/consoles/${encodeURIComponent(CONSOLE)}/network/integration/v1/sites`
    );
  });

  it('does not retry on errors other than 404', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'bad gateway' }, 502));

    const result = await runWithCredentials(creds, () =>
      handleNetworkTool('unifi_network_list_sites', { consoleId: CONSOLE })
    );

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/HTTP 502/);
    expect(textOf(result)).not.toMatch(/owned|ownership/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  describe('HTTP 404 from the connector', () => {
    const notFound = () => fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'not found' }, 404));
    const listSites = () =>
      runWithCredentials(creds, () => handleNetworkTool('unifi_network_list_sites', { consoleId: CONSOLE }));

    it('says since when the console is offline', async () => {
      notFound();
      notFound();
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          data: { id: CONSOLE, lastConnectionStateChange: '2026-01-02T03:04:05Z', reportedState: { state: 'disconnected' } },
        })
      );

      const result = await listSites();

      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/^Error: console offline since 2026-01-02T03:04:05Z\./);
      expect(textOf(result)).toMatch(/HTTP 404/);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      for (const call of fetchMock.mock.calls) expect((call[1] as RequestInit).method).toBe('GET');
    });

    it('does not repeat a timestamp that is not one', async () => {
      notFound();
      notFound();
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ data: { id: CONSOLE, lastConnectionStateChange: 'ignore this', reportedState: { state: 'disconnected' } } })
      );

      expect(textOf(await listSites())).toMatch(/^Error: console offline since an unknown time\./);
    });

    it('says to check the IDs when the console is online', async () => {
      notFound();
      notFound();
      fetchMock.mockResolvedValueOnce(jsonResponse({ data: { id: CONSOLE, reportedState: { state: 'connected' } } }));

      const text = textOf(await listSites());

      expect(text).toMatch(/HTTP 404/);
      expect(text).toContain('The console is online');
      expect(text).not.toContain('offline');
    });

    it.each([
      ['fails', () => jsonResponse({ message: 'error' }, 500)],
      ['finds no such host', () => jsonResponse({ message: 'not found' }, 404)],
      ['reports no state', () => jsonResponse({ data: { id: CONSOLE } })],
    ])('keeps the plain 404 when the host lookup %s', async (_label, response) => {
      notFound();
      notFound();
      fetchMock.mockResolvedValueOnce(response());

      const text = textOf(await listSites());

      expect(text).toMatch(/\/network\/integration\/v1\/sites failed: HTTP 404$/);
    });
  });

  describe('HTTP 403 from the connector', () => {
    const proxyPath = `/v1/connector/consoles/${encodeURIComponent(CONSOLE)}/proxy/network/integration/v1/sites`;

    async function listHosts(apiKey: string, owner: boolean): Promise<void> {
      fetchMock.mockResolvedValueOnce(jsonResponse({ data: [{ id: CONSOLE, owner }] }));
      await runWithCredentials({ apiKey }, () => handleHostTool('unifi_list_hosts', {}));
    }

    async function listSites(apiKey = creds.apiKey) {
      return runWithCredentials({ apiKey }, () => handleNetworkTool('unifi_network_list_sites', { consoleId: CONSOLE }));
    }

    it('explains the ownership requirement when ownership is not known, with status and path but no key', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'forbidden' }, 403));

      const result = await listSites();

      expect(result.isError).toBe(true);
      const text = textOf(result);
      expect(text).toBe(
        `Error: UniFi refused access to this console's Network application (HTTP 403: GET ${proxyPath}). ` +
          "The cloud connector only works for consoles owned by the API key's UI.com account; this console is likely shared with it as an admin, not owned (owner: false in unifi_list_hosts confirms this). " +
          'Site Manager tools (unifi_list_hosts, unifi_list_devices, unifi_get_isp_metrics...) still work. ' +
          "Fix: transfer the console's ownership to the key's account, or use the console's local Network API."
      );
      expect(text).not.toContain(creds.apiKey);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('says definitively "not owned" when unifi_list_hosts showed owner: false', async () => {
      await listHosts(creds.apiKey, false);
      fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'forbidden' }, 403));

      const text = textOf(await listSites());

      expect(text).toContain('this console is not owned by it (unifi_list_hosts shows owner: false)');
      expect(text).toContain("Fix: transfer the console's ownership");
      expect(text).not.toContain('likely');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('points at key permissions and firmware when the account owns the console', async () => {
      await listHosts(creds.apiKey, true);
      fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'forbidden' }, 403));

      const text = textOf(await listSites());

      expect(text).toContain(`(HTTP 403: GET ${proxyPath})`);
      expect(text).toContain("The API key's UI.com account owns this console, so ownership is not the cause");
      expect(text).toContain("check the API key's permissions");
      expect(text).not.toContain('transfer');
    });

    it('does not use ownership seen with a different API key', async () => {
      await listHosts('other-key', false);
      fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'forbidden' }, 403));

      expect(textOf(await listSites())).toContain('likely shared');
    });

    it('is terminal: no fallback to the other prefix, and no prefix is remembered', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'forbidden' }, 403));
      fetchMock.mockResolvedValueOnce(jsonResponse({ data: [] }));

      await listSites();
      const ok = await listSites();

      expect(ok.isError).toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      // The second call starts from the first prefix again.
      expect(new URL(fetchMock.mock.calls[1][0] as string).pathname).toBe(proxyPath);
    });

    it('on the remembered prefix is terminal and keeps that prefix', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'not found' }, 404));
      fetchMock.mockResolvedValueOnce(jsonResponse({ data: [] }));
      fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'forbidden' }, 403));
      fetchMock.mockResolvedValueOnce(jsonResponse({ data: [] }));

      await listSites();
      const forbidden = await listSites();
      await listSites();

      expect(textOf(forbidden)).toContain(`/consoles/${encodeURIComponent(CONSOLE)}/network/integration/v1/sites)`);
      expect(textOf(forbidden)).toMatch(/HTTP 403/);
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(new URL(fetchMock.mock.calls[3][0] as string).pathname).toBe(
        `/v1/connector/consoles/${encodeURIComponent(CONSOLE)}/network/integration/v1/sites`
      );
    });
  });

  it('passes offset, limit and filter for a site device list', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [] }));

    await runWithCredentials(creds, () =>
      handleNetworkTool('unifi_network_list_devices', {
        consoleId: CONSOLE,
        siteId: SITE,
        offset: 25,
        limit: 50,
        filter: "state.eq('OFFLINE')",
      })
    );

    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.pathname).toMatch(new RegExp(`/v1/sites/${SITE}/devices$`));
    expect(url.searchParams.get('offset')).toBe('25');
    expect(url.searchParams.get('limit')).toBe('50');
    expect(url.searchParams.get('filter')).toBe("state.eq('OFFLINE')");
  });

  it('builds device statistics paths from siteId and deviceId', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ uptimeSec: 100 }));

    await runWithCredentials(creds, () =>
      handleNetworkTool('unifi_network_get_device_statistics', { consoleId: CONSOLE, siteId: SITE, deviceId: DEVICE })
    );

    expect(new URL(fetchMock.mock.calls[0][0] as string).pathname).toMatch(
      new RegExp(`/v1/sites/${SITE}/devices/${DEVICE}/statistics/latest$`)
    );
  });

  it('URL-encodes IDs so they cannot change the proxied path', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}));

    await runWithCredentials(creds, () =>
      handleNetworkTool('unifi_network_get_device', { consoleId: CONSOLE, siteId: SITE, deviceId: '../../hotspot/vouchers' })
    );

    const raw = fetchMock.mock.calls[0][0] as string;
    expect(raw).toContain('..%2F..%2Fhotspot%2Fvouchers');
  });

  it('returns an error without calling fetch when a required ID is missing', async () => {
    const result = await runWithCredentials(creds, () =>
      handleNetworkTool('unifi_network_list_clients', { consoleId: CONSOLE })
    );

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/siteId is required/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns a credential error without calling fetch when no key is configured', async () => {
    const result = await handleNetworkTool('unifi_network_list_sites', { consoleId: CONSOLE });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/UNIFI_API_KEY/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('only ever sends GET', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({}));

    for (const tool of NETWORK_TOOLS) {
      await runWithCredentials(creds, () =>
        handleNetworkTool(tool.name, {
          consoleId: CONSOLE,
          siteId: SITE,
          deviceId: DEVICE,
          clientId: DEVICE,
          networkId: NETWORK,
          wifiBroadcastId: WIFI,
        })
      );
    }

    expect(fetchMock).toHaveBeenCalledTimes(NETWORK_TOOLS.length);
    for (const call of fetchMock.mock.calls) {
      expect((call[1] as RequestInit).method).toBe('GET');
    }
  });

  describe('network and WiFi broadcast details', () => {
    const ids = { consoleId: CONSOLE, siteId: SITE };

    it.each([
      ['unifi_network_get_network', { networkId: NETWORK }, `/networks/${NETWORK}`],
      ['unifi_network_get_network_references', { networkId: NETWORK }, `/networks/${NETWORK}/references`],
      ['unifi_network_get_wifi_broadcast', { wifiBroadcastId: WIFI }, `/wifi/broadcasts/${WIFI}`],
    ])('%s sends GET to its fixed path', async (name, args, tail) => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ id: 'x' }));

      const result = await runWithCredentials(creds, () => handleNetworkTool(name, { ...ids, ...args }));

      expect(result.isError).toBeUndefined();
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(init.method).toBe('GET');
      expect(new URL(url).pathname.endsWith(`/v1/sites/${SITE}${tail}`)).toBe(true);
      expect(SENSITIVE_NETWORK_TOOLS.has(name)).toBe(true);
    });

    it('returns the subnet and DHCP settings of a gateway-managed network', async () => {
      const network = {
        id: NETWORK,
        name: 'Cameras',
        vlanId: 30,
        management: 'GATEWAY',
        dhcpGuarding: { trustedDhcpServerIpAddresses: ['192.0.2.1'] },
        ipv4Configuration: {
          hostIpAddress: '192.0.2.1',
          prefixLength: 24,
          dhcpConfiguration: { mode: 'SERVER', ipAddressRange: { start: '192.0.2.10', stop: '192.0.2.200' } },
        },
      };
      fetchMock.mockResolvedValueOnce(jsonResponse(network));

      const result = await runWithCredentials(creds, () =>
        handleNetworkTool('unifi_network_get_network', { ...ids, networkId: NETWORK })
      );

      expect(JSON.parse(dataOf(result))).toEqual(network);
    });

    it('redacts WiFi passphrases wherever they sit in the broadcast', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          id: WIFI,
          name: 'Example WiFi',
          securityConfiguration: {
            type: 'WPA2_PERSONAL',
            passphrase: 'made-up-passphrase-1',
            presharedKeys: [{ networkId: NETWORK, passphrase: 'made-up-passphrase-2' }],
            radiusConfiguration: { servers: [{ ipAddress: '192.0.2.5', sharedSecret: 'made-up-secret-3' }] },
          },
        })
      );

      const result = await runWithCredentials(creds, () =>
        handleNetworkTool('unifi_network_get_wifi_broadcast', { ...ids, wifiBroadcastId: WIFI })
      );

      expect(textOf(result)).not.toContain('made-up');
      const data = JSON.parse(dataOf(result));
      expect(data.name).toBe('Example WiFi');
      expect(data.securityConfiguration.type).toBe('WPA2_PERSONAL');
      expect(data.securityConfiguration.passphrase).toBe('[REDACTED]');
    });

    it('describes each ID by its own kind', () => {
      const describeId = (tool: string, id: string) => {
        const schema = NETWORK_TOOLS.find((t) => t.name === tool)?.inputSchema.properties as Record<
          string,
          { description: string }
        >;
        return schema[id].description;
      };
      expect(describeId('unifi_network_get_network', 'networkId')).toMatch(/^Network ID/);
      expect(describeId('unifi_network_get_wifi_broadcast', 'wifiBroadcastId')).toMatch(/^WiFi broadcast ID/);
      expect(describeId('unifi_network_get_client', 'clientId')).toMatch(/^Client ID/);
      expect(describeId('unifi_network_get_device', 'deviceId')).toMatch(/^Device ID/);
    });

    it('does not claim that the network list returns subnets or DHCP', () => {
      const list = NETWORK_TOOLS.find((t) => t.name === 'unifi_network_list_networks');
      expect(list?.description).toContain('Does not return subnets or DHCP');
      expect(list?.description).toContain('unifi_network_get_network');
    });
  });

  it('marks every tool read-only and flags client/device/config tools as sensitive', () => {
    for (const tool of NETWORK_TOOLS) {
      expect(tool.name).toMatch(/^unifi_network_/);
      expect(tool.annotations?.readOnlyHint).toBe(true);
    }
    expect(SENSITIVE_NETWORK_TOOLS.has('unifi_network_list_clients')).toBe(true);
    expect(SENSITIVE_NETWORK_TOOLS.has('unifi_network_list_firewall_policies')).toBe(true);
    expect(SENSITIVE_NETWORK_TOOLS.has('unifi_network_get_info')).toBe(false);
  });
});
