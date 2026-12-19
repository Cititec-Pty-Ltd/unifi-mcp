import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleSiteTool } from '../tools/sites.js';
import { runWithCredentials } from '../client.js';
import { RATE_LIMIT_RETRY, fetchWithRateLimitRetry, parseRetryAfter, retryDelayMs, routeTemplate } from '../rate-limit.js';
import { jsonResponse, textOf } from './test-helpers.js';

function limited(retryAfter?: string, status = 429): Response {
  return new Response(JSON.stringify({ code: 'rate_limit', message: 'rate limit exceeded' }), {
    status,
    headers: { 'Content-Type': 'application/json', ...(retryAfter ? { 'Retry-After': retryAfter } : {}) },
  });
}

describe('parseRetryAfter', () => {
  it('reads delay-seconds, rounding fractions up', () => {
    expect(parseRetryAfter('5')).toBe(5000);
    expect(parseRetryAfter('5.372786998')).toBe(5373);
    expect(parseRetryAfter(' 0 ')).toBe(0);
  });

  it('reads an HTTP date relative to now', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(parseRetryAfter('Thu, 01 Jan 2026 00:00:07 GMT', now)).toBe(7000);
    expect(parseRetryAfter('Wed, 31 Dec 2025 23:59:00 GMT', now)).toBe(0);
  });

  it('ignores missing or invalid values', () => {
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter('')).toBeUndefined();
    expect(parseRetryAfter('soon')).toBeUndefined();
    expect(parseRetryAfter('-3')).toBeUndefined();
  });
});

describe('retryDelayMs', () => {
  it('uses Retry-After when given, up to 10 s', () => {
    expect(retryDelayMs(0, 3000)).toBe(3000);
    expect(retryDelayMs(0, 0)).toBe(0);
    expect(retryDelayMs(0, RATE_LIMIT_RETRY.maxWaitMs)).toBe(10_000);
  });

  it('does not retry without Retry-After (no invented backoff)', () => {
    expect(retryDelayMs(0, undefined)).toBeUndefined();
  });

  it('retries at most once', () => {
    expect(RATE_LIMIT_RETRY.maxRetries).toBe(1);
    expect(retryDelayMs(1, 1000)).toBeUndefined();
  });

  it('does not wait longer than maxWaitMs', () => {
    expect(retryDelayMs(0, RATE_LIMIT_RETRY.maxWaitMs + 1)).toBeUndefined();
  });
});

describe('request retry on 429', () => {
  const fetchMock = vi.fn();
  const creds = { apiKey: 'key-1' };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('waits for Retry-After and returns the retried success', async () => {
    fetchMock.mockResolvedValueOnce(limited('2')).mockResolvedValueOnce(jsonResponse({ data: [] }));

    const pending = runWithCredentials(creds, () => handleSiteTool('unifi_list_sites', {}));
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.isError).toBeUndefined();
  });

  it('gives each attempt a fresh request (new timeout signal)', async () => {
    fetchMock.mockResolvedValueOnce(limited('1')).mockResolvedValueOnce(jsonResponse({ data: [] }));

    const pending = runWithCredentials(creds, () => handleSiteTool('unifi_list_sites', {}));
    await vi.advanceTimersByTimeAsync(1000);
    await pending;

    const first = fetchMock.mock.calls[0][1] as RequestInit;
    const second = fetchMock.mock.calls[1][1] as RequestInit;
    expect(first.signal).not.toBe(second.signal);
  });

  it('gives up after maxRetries and reports the last Retry-After', async () => {
    fetchMock.mockImplementation(async () => limited('3'));

    const pending = runWithCredentials(creds, () => handleSiteTool('unifi_list_sites', {}));
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await pending;

    expect(fetchMock).toHaveBeenCalledTimes(RATE_LIMIT_RETRY.maxRetries + 1);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/HTTP 429.*try again in 3 s/i);
  });

  it('fails at once without Retry-After, reporting the 60 s default', async () => {
    fetchMock.mockImplementation(async () => limited());

    const result = await runWithCredentials(creds, () => handleSiteTool('unifi_list_sites', {}));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(textOf(result)).toMatch(/HTTP 429.*Try again in 60 s\./);
  });

  it('clamps Retry-After: 0 to 1 s in the error once the single retry is used', async () => {
    fetchMock.mockImplementation(async () => limited('0'));

    const pending = runWithCredentials(creds, () => handleSiteTool('unifi_list_sites', {}));
    await vi.advanceTimersByTimeAsync(0);
    const result = await pending;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(textOf(result)).toMatch(/HTTP 429.*Try again in 1 s\./);
  });

  it('retries a 503 only when it carries Retry-After', async () => {
    fetchMock.mockResolvedValueOnce(limited(undefined, 503));

    const result = await runWithCredentials(creds, () => handleSiteTool('unifi_list_sites', {}));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/HTTP 503/);

    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(limited('1', 503)).mockResolvedValueOnce(jsonResponse({ data: [] }));
    const pending = runWithCredentials(creds, () => handleSiteTool('unifi_list_sites', {}));
    await vi.advanceTimersByTimeAsync(1000);
    expect((await pending).isError).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry other errors', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'nope' }, 500));

    const result = await runWithCredentials(creds, () => handleSiteTool('unifi_list_sites', {}));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.isError).toBe(true);
  });
});

describe('routeTemplate', () => {
  it('keeps fixed segments and replaces identifiers', () => {
    expect(routeTemplate('/v1/sites')).toBe('/v1/sites');
    expect(routeTemplate('/v1/hosts/900A6F00301100000000074A6BA90000:123456789')).toBe('/v1/hosts/{param}');
    expect(routeTemplate('/v1/sd-wan-configs/8f3c2a10-aaaa-bbbb-cccc-0123456789ab/status')).toBe('/v1/sd-wan-configs/{param}/status');
    expect(routeTemplate('/v1/isp-metrics/5m/query')).toBe('/v1/isp-metrics/{param}/query');
  });

  it('drops the query string and treats unknown segments as identifiers', () => {
    expect(routeTemplate('/v1/devices?hostIds[]=abc&pageSize=10')).toBe('/v1/devices');
    expect(routeTemplate('/v1/some-new-thing/xyz')).toBe('/v1/{param}/{param}');
  });

  it('keeps the fixed connector and Network API segments and replaces console, site and device IDs', () => {
    expect(
      routeTemplate('/v1/connector/consoles/CONSOLE-ID-SECRET/proxy/network/integration/v1/sites/SITE-SECRET/devices/DEVICE-SECRET/statistics/latest')
    ).toBe('/v1/connector/consoles/{param}/proxy/network/integration/v1/sites/{param}/devices/{param}/statistics/latest');
    expect(routeTemplate('/v1/connector/consoles/c1/network/integration/v1/sites/s1/vpn/site-to-site-tunnels?limit=200')).toBe(
      '/v1/connector/consoles/{param}/network/integration/v1/sites/{param}/vpn/site-to-site-tunnels'
    );
  });
});

describe('retry diagnostics', () => {
  const fetchMock = vi.fn();
  let errorSpy: { mock: { calls: unknown[][] }; mockRestore(): void };
  const previousLevel = process.env.LOG_LEVEL;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    process.env.LOG_LEVEL = 'debug';
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    errorSpy.mockRestore();
    if (previousLevel === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = previousLevel;
  });

  const logged = (): string => errorSpy.mock.calls.map((call) => call.map(String).join(' ')).join('\n');

  it('logs the route template, not the concrete host or SD-WAN config ID, in the retry warning', async () => {
    fetchMock.mockResolvedValueOnce(limited('1')).mockResolvedValueOnce(jsonResponse({ data: {} }));

    const pending = fetchWithRateLimitRetry(
      'https://api.ui.com/v1/hosts/HOST-ID-SECRET-123?x=1',
      '/v1/hosts/HOST-ID-SECRET-123?x=1',
      () => ({ method: 'GET' })
    );
    await vi.advanceTimersByTimeAsync(1000);
    await pending;

    const out = logged();
    expect(out).toMatch(/slow down; retrying/);
    expect(out).toContain('/v1/hosts/{param}');
    expect(out).not.toContain('HOST-ID-SECRET-123');
  });

  it('records a failed response-body cancel with the status and still retries', async () => {
    const failing = {
      status: 429,
      headers: new Headers({ 'Retry-After': '1' }),
      body: { cancel: () => Promise.reject(new TypeError('stream locked: secret-body-text')) },
    } as unknown as Response;
    fetchMock.mockResolvedValueOnce(failing).mockResolvedValueOnce(jsonResponse({ data: [] }));

    const pending = fetchWithRateLimitRetry('https://api.ui.com/v1/sites', '/v1/sites', () => ({ method: 'GET' }));
    await vi.advanceTimersByTimeAsync(1000);
    const res = await pending;

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const out = logged();
    expect(out).toMatch(/Could not cancel the rate-limited response body/);
    expect(out).toContain('"status":429');
    expect(out).toContain('TypeError');
    expect(out).not.toContain('secret-body-text');
  });
});
