import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALL_TOOLS, dispatchToolCall } from '../tools/index.js';
import { resetHostOwnershipCache, resetNetworkPrefixCache, runWithCredentials } from '../client.js';
import { MAX_ID_LENGTH, idProblem, validateToolArgs } from '../tools/validate.js';
import { jsonResponse, textOf } from './test-helpers.js';

// Made-up IDs in the shapes UniFi uses.
const CONSOLE = '0A1B2C3D4E5F00000000012345670000000001234567000000006789ABCD:1234567890';
const SITE = '11111111-2222-3333-4444-555555555555';
const DEVICE = '66666666-7777-8888-9999-000000000000';
const CLOUD_SITE = '661900ae6aec8f548d49fd54';

const BAD_IDS: Array<[string, string]> = [
  ['a slash', 'abc/def'],
  ['a path traversal', '../../hotspot/vouchers'],
  ['a backslash', 'abc\\def'],
  ['a question mark', 'abc?x=1'],
  ['a hash', 'abc#frag'],
  ['a percent sign', 'abc%2Fdef'],
  ['a space', 'abc def'],
  ['surrounding spaces', ' abc '],
  ['a tab', 'abc\tdef'],
  ['a newline', 'abc\ndef'],
  ['a NUL', 'abc\u0000def'],
  ['a single dot', '.'],
  ['two dots', '..'],
  ['nothing', ''],
  ['too many characters', 'a'.repeat(MAX_ID_LENGTH + 1)],
];

describe('idProblem', () => {
  it.each([
    ['a UUID', SITE],
    ['a console ID', CONSOLE],
    ['a short console ID', 'ABC123:42'],
    ['a hex site ID', CLOUD_SITE],
    ['a MAC address', 'aa:bb:cc:dd:ee:ff'],
    ['a MAC with dashes', 'AA-BB-CC-DD-EE-FF'],
    ['a bare MAC', 'aabbccddeeff'],
    ['a dotted name', 'config.v1_main'],
    ['a number', '42'],
    ['the longest ID', 'a'.repeat(MAX_ID_LENGTH)],
  ])('accepts %s', (_label, value) => {
    expect(idProblem(value)).toBeNull();
  });

  it.each(BAD_IDS)('refuses %s', (_label, value) => {
    expect(idProblem(value)).toEqual(expect.any(String));
  });
});

describe('dispatchToolCall argument validation', () => {
  const fetchMock = vi.fn();
  const creds = { apiKey: 'key-1' };
  const call = (name: string, args: Record<string, unknown>) =>
    runWithCredentials(creds, () => dispatchToolCall(name, args));

  async function expectRefused(name: string, args: Record<string, unknown>, message: RegExp): Promise<void> {
    const result = await call(name, args);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^Error: Invalid arguments: /);
    expect(textOf(result)).toMatch(message);
    expect(fetchMock).not.toHaveBeenCalled();
  }

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => jsonResponse({ data: [] }));
    resetNetworkPrefixCache();
    resetHostOwnershipCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('IDs used in URL paths', () => {
    it.each(BAD_IDS)('refuses a host ID with %s before any request', async (_label, value) => {
      await expectRefused('unifi_get_host', { id: value }, /^Error: Invalid arguments: id must /);
    });

    it.each(BAD_IDS)('refuses a console ID with %s before any request', async (_label, value) => {
      await expectRefused('unifi_network_list_sites', { consoleId: value }, /consoleId must /);
    });

    it.each([
      ['unifi_get_sdwan_config', { id: '..' }, /id must not be/],
      ['unifi_get_sdwan_config_status', { id: 'c1/../../hosts' }, /id must not contain/],
      ['unifi_network_list_clients', { consoleId: CONSOLE, siteId: '../x' }, /siteId must not contain/],
      ['unifi_network_get_device', { consoleId: CONSOLE, siteId: SITE, deviceId: '..' }, /deviceId must not be/],
      ['unifi_network_get_client', { consoleId: CONSOLE, siteId: SITE, clientId: 'a?b' }, /clientId must not contain/],
      ['unifi_network_get_network', { consoleId: CONSOLE, siteId: SITE, networkId: 'a/b' }, /networkId must not contain/],
      [
        'unifi_network_get_network_references',
        { consoleId: CONSOLE, siteId: SITE, networkId: '..' },
        /networkId must not be/,
      ],
      [
        'unifi_network_get_wifi_broadcast',
        { consoleId: CONSOLE, siteId: SITE, wifiBroadcastId: 'a%2Fb' },
        /wifiBroadcastId must not contain/,
      ],
      ['unifi_list_devices', { hostIds: [CONSOLE, 'bad/id'] }, /hostIds\[1\] must not contain/],
      [
        'unifi_query_isp_metrics',
        { type: '5m', sites: [{ hostId: CONSOLE, siteId: 'bad#id' }] },
        /sites\[0\]\.siteId must not contain/,
      ],
    ] as Array<[string, Record<string, unknown>, RegExp]>)('%s refuses a bad ID', async (name, args, message) => {
      await expectRefused(name, args, message);
    });

    it('does not echo the refused value', async () => {
      const result = await call('unifi_get_host', { id: '../../secret-path' });
      expect(textOf(result)).not.toContain('secret-path');
    });

    it('still accepts real ID shapes and puts them in the path', async () => {
      expect((await call('unifi_get_host', { id: CONSOLE })).isError).toBeUndefined();
      expect(new URL(fetchMock.mock.calls[0][0] as string).pathname).toBe(`/v1/hosts/${encodeURIComponent(CONSOLE)}`);

      fetchMock.mockClear();
      const result = await call('unifi_network_get_device', { consoleId: CONSOLE, siteId: SITE, deviceId: DEVICE });
      expect(result.isError).toBeUndefined();
      expect(new URL(fetchMock.mock.calls[0][0] as string).pathname).toBe(
        `/v1/connector/consoles/${encodeURIComponent(CONSOLE)}/proxy/network/integration/v1/sites/${SITE}/devices/${DEVICE}`
      );

      expect((await call('unifi_list_devices', { hostIds: [CONSOLE, 'ABC123:42'] })).isError).toBeUndefined();
      expect(
        (await call('unifi_query_isp_metrics', { type: '1h', sites: [{ hostId: CONSOLE, siteId: CLOUD_SITE }] })).isError
      ).toBeUndefined();
    });
  });

  describe('schema limits, enums and types', () => {
    it.each([
      ['unifi_get_host', {}, /id is required/],
      ['unifi_get_host', { id: null }, /id is required/],
      ['unifi_get_host', { id: 42 }, /id must be a string/],
      ['unifi_get_isp_metrics', {}, /type is required/],
      ['unifi_get_isp_metrics', { type: '15m' }, /type must be one of: 5m, 1h/],
      ['unifi_get_isp_metrics', { type: '5m', duration: '1y' }, /duration must be one of: 24h, 7d, 30d/],
      ['unifi_get_isp_metrics', { type: '5m/../../hosts' }, /type must be one of/],
      ['unifi_query_isp_metrics', { type: '5m' }, /sites is required/],
      ['unifi_query_isp_metrics', { type: '5m', sites: 'all' }, /sites must be a list/],
      ['unifi_query_isp_metrics', { type: '5m', sites: [{ hostId: CONSOLE }] }, /sites\[0\]\.siteId is required/],
      ['unifi_query_isp_metrics', { type: '5m', sites: ['x'] }, /sites\[0\] must be an object/],
      ['unifi_list_sites', { pageSize: 0 }, /pageSize must be at least 1/],
      ['unifi_list_sites', { pageSize: '50' }, /pageSize must be a whole number/],
      ['unifi_list_sites', { pageSize: 2.5 }, /pageSize must be a whole number/],
      ['unifi_list_sites', { nextToken: 7 }, /nextToken must be a string/],
      ['unifi_list_devices', { hostIds: CONSOLE }, /hostIds must be a list/],
      ['unifi_list_devices', { hostIds: [7] }, /hostIds\[0\] must be a string/],
      ['unifi_network_list_devices', { consoleId: CONSOLE, siteId: SITE, limit: 201 }, /limit must be at most 200/],
      ['unifi_network_list_devices', { consoleId: CONSOLE, siteId: SITE, limit: -1 }, /limit must be at least 0/],
      ['unifi_network_list_devices', { consoleId: CONSOLE, siteId: SITE, limit: Infinity }, /limit must be a whole number/],
      ['unifi_network_list_devices', { consoleId: CONSOLE, siteId: SITE, offset: -5 }, /offset must be at least 0/],
      ['unifi_network_list_devices', { consoleId: CONSOLE, siteId: SITE, filter: {} }, /filter must be a string/],
      ['unifi_network_list_devices', { consoleId: CONSOLE }, /siteId is required/],
    ] as Array<[string, Record<string, unknown>, RegExp]>)('%s refuses %j', async (name, args, message) => {
      await expectRefused(name, args, message);
    });

    it('accepts values at the declared limits', async () => {
      const result = await call('unifi_network_list_devices', {
        consoleId: CONSOLE,
        siteId: SITE,
        offset: 0,
        limit: 200,
        filter: "state.eq('OFFLINE')",
      });

      expect(result.isError).toBeUndefined();
      const url = new URL(fetchMock.mock.calls[0][0] as string);
      expect(url.searchParams.get('limit')).toBe('200');
      expect(url.searchParams.get('filter')).toBe("state.eq('OFFLINE')");

      expect((await call('unifi_list_sites', { pageSize: 1, nextToken: 'tok-1' })).isError).toBeUndefined();
      expect((await call('unifi_get_isp_metrics', { type: '1h', duration: '30d' })).isError).toBeUndefined();
      expect((await call('unifi_list_sdwan_configs', {})).isError).toBeUndefined();
    });

    it('validates before looking for credentials', async () => {
      const result = await dispatchToolCall('unifi_get_host', { id: '..' });
      expect(textOf(result)).toMatch(/Invalid arguments/);
    });

    it('still reports an unknown tool', async () => {
      const result = await dispatchToolCall('unifi_delete_everything', { id: '..' });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe('Unknown tool: unifi_delete_everything');
    });
  });

  it('refuses arguments that are not an object', () => {
    const tool = ALL_TOOLS.find((t) => t.name === 'unifi_list_sites')!;
    expect(validateToolArgs(tool, [])).toBe('arguments must be an object');
    expect(validateToolArgs(tool, null)).toBe('arguments must be an object');
    expect(validateToolArgs(tool, {})).toBeNull();
  });

  it('every tool accepts a minimal valid call for its schema', () => {
    const sample: Record<string, unknown> = {
      id: CONSOLE,
      consoleId: CONSOLE,
      siteId: SITE,
      deviceId: DEVICE,
      clientId: DEVICE,
      networkId: DEVICE,
      wifiBroadcastId: DEVICE,
      type: '5m',
      sites: [{ hostId: CONSOLE, siteId: CLOUD_SITE }],
    };
    for (const tool of ALL_TOOLS) {
      const required = (tool.inputSchema.required ?? []) as string[];
      const args = Object.fromEntries(required.map((key) => [key, sample[key]]));
      expect(validateToolArgs(tool, args), tool.name).toBeNull();
    }
  });
});
