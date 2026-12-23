import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchToolCall } from '../tools/index.js';
import { runWithCredentials } from '../client.js';
import { dataOf, jsonResponse, textOf } from './test-helpers.js';

const host = (id: string, name: string, state: string | undefined, changed: string, extra: object = {}) => ({
  id,
  ipAddress: '203.0.113.10',
  lastConnectionStateChange: changed,
  latestBackupTime: '2026-01-01T00:00:00Z',
  userData: { email: 'someone@example.com' },
  reportedState: { name, state, hardware: { name: 'Example Gateway', mac: 'AABBCCDDEEFF' } },
  ...extra,
});

describe('unifi_list_offline', () => {
  const fetchMock = vi.fn();
  const call = () => runWithCredentials({ apiKey: 'key-1' }, () => dispatchToolCall('unifi_list_offline', {}));

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lists offline consoles, newest first, with their likely replacement, in one GET', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        data: [
          host('OLD:1', 'Example Office', 'disconnected', '2026-01-05T00:00:00Z'),
          host('NEW:2', 'example office ', 'connected', '2026-01-06T00:00:00Z'),
          host('SHOP:3', 'Example Shop', 'disconnected', '2026-02-01T00:00:00Z'),
          host('ODD:4', 'Example Lab', undefined, '2026-01-01T00:00:00Z'),
        ],
      })
    );

    const result = await call();

    expect(result.isError).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new URL(url).pathname).toBe('/v1/hosts');
    expect(init.method).toBe('GET');

    const data = JSON.parse(dataOf(result));
    expect(data).toMatchObject({ totalConsoles: 4, onlineCount: 1, offlineCount: 2 });
    expect(data.offline.map((h: { id: string }) => h.id)).toEqual(['SHOP:3', 'OLD:1']);
    expect(data.offline[0].onlineWithSameName).toEqual([]);
    expect(data.offline[1]).toEqual({
      id: 'OLD:1',
      name: 'Example Office',
      model: 'Example Gateway',
      state: 'disconnected',
      offlineSince: '2026-01-05T00:00:00Z',
      latestBackupTime: '2026-01-01T00:00:00Z',
      publicIp: '203.0.113.10',
      onlineWithSameName: [
        {
          id: 'NEW:2',
          name: 'example office',
          model: 'Example Gateway',
          state: 'connected',
          onlineSince: '2026-01-06T00:00:00Z',
        },
      ],
    });
    expect(data.stateNotReported.map((h: { id: string }) => h.id)).toEqual(['ODD:4']);
    expect(textOf(result)).not.toContain('someone@example.com');
  });

  it('does not match consoles that have no name', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        data: [
          { id: 'A:1', reportedState: { state: 'disconnected' } },
          { id: 'B:2', reportedState: { state: 'connected' } },
        ],
      })
    );

    const data = JSON.parse(dataOf(await call()));
    expect(data.offline).toEqual([
      expect.objectContaining({ id: 'A:1', name: null, offlineSince: null, onlineWithSameName: [] }),
    ]);
  });

  it('follows nextToken when the list is split', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ data: [host('A:1', 'One', 'disconnected', '2026-01-01T00:00:00Z')], nextToken: 'page2' })
    );
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [host('B:2', 'One', 'connected', '2026-01-02T00:00:00Z')] }));

    const data = JSON.parse(dataOf(await call()));

    expect(new URL(fetchMock.mock.calls[1][0] as string).searchParams.get('nextToken')).toBe('page2');
    expect(data.offline[0].onlineWithSameName[0].id).toBe('B:2');
    expect(data.warning).toBeUndefined();
  });

  it('warns instead of looping when UniFi keeps sending the same token', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ data: [host('A:1', 'One', 'connected', '')], nextToken: 'same' }));

    const data = JSON.parse(dataOf(await call()));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(data.warning).toMatch(/some consoles are missing/);
  });

  it('reports an API error', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'error' }, 500));
    const result = await call();
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/HTTP 500/);
  });
});
