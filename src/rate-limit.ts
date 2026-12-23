import { logger } from './utils/logger.js';

/**
 * Bounded retry for rate-limited UniFi responses.
 *
 * UniFi answers 429 with a `Retry-After` header (seconds; an HTTP date is
 * also accepted). Fleet 429 policy: a Retry-After of at most 10 s is waited
 * for and retried once, so a brief burst does not surface as a tool error.
 * With no Retry-After, or a longer one, the 429 is returned at once (no
 * invented backoff), so a tool call is never held for long. A 503 is retried
 * the same way only when it carries Retry-After; every call this client
 * makes is a read, so replaying one cannot change anything.
 */
export const RATE_LIMIT_RETRY = {
  /** Retries after the first attempt (fleet 429 policy: at most one). */
  maxRetries: 1,
  /** Longest wait that is retried. A missing or larger Retry-After is not retried. */
  maxWaitMs: 10_000,
};

/** Parses a Retry-After value into milliseconds from `now`; undefined if absent or invalid. */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.ceil(Number(trimmed) * 1000);
  // Otherwise it must be an HTTP date ("Wed, 21 Oct 2015 07:28:00 GMT").
  if (!/[a-z]/i.test(trimmed)) return undefined;
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - now);
}

/** Whole seconds from a response's Retry-After header (at least 1), or undefined. */
export function retryAfterSecondsOf(res: Response): number | undefined {
  const ms = parseRetryAfter(res.headers.get('retry-after'));
  return ms === undefined ? undefined : Math.max(1, Math.ceil(ms / 1000));
}

/**
 * Milliseconds to wait before retry number `attempt` (0-based), or
 * undefined when the request should not be retried. Only a Retry-After the
 * vendor sent is waited for: with no header, or one over maxWaitMs, the
 * caller gets the error at once (no invented backoff).
 */
export function retryDelayMs(attempt: number, retryAfterMs: number | undefined): number | undefined {
  if (attempt >= RATE_LIMIT_RETRY.maxRetries) return undefined;
  if (retryAfterMs === undefined || retryAfterMs > RATE_LIMIT_RETRY.maxWaitMs) return undefined;
  return retryAfterMs;
}

/**
 * Path segments that are fixed parts of the UniFi Site Manager API and of the
 * Network integration API reached through the cloud connector, safe to log
 * as-is. Anything else (console, host, site, device, client and SD-WAN config
 * IDs, metric types) is logged as '{param}'.
 */
const STATIC_PATH_SEGMENTS = new Set([
  // Site Manager API
  'v1', 'sites', 'hosts', 'devices', 'isp-metrics', 'sd-wan-configs', 'query', 'status',
  // Cloud connector and Network integration API (unifi_network_* tools)
  'connector', 'consoles', 'proxy', 'network', 'integration', 'info', 'clients', 'pending-devices',
  'statistics', 'latest', 'networks', 'references', 'wans', 'wifi', 'broadcasts', 'firewall', 'policies', 'zones',
  'acl-rules', 'vpn', 'servers', 'site-to-site-tunnels',
  // The console's older Network API (tools/port-vlans.ts)
  'api', 's', 'stat', 'sta', 'device', 'rest', 'networkconf', 'portconf',
]);

/**
 * Reduces a request path to its route template for logging: the query string
 * is dropped and every segment that is not a known fixed segment (host IDs,
 * SD-WAN config IDs, metric types) becomes '{param}'. Retry warnings log this,
 * never the concrete path, so resource identifiers do not reach log collectors.
 */
export function routeTemplate(path: string): string {
  const withoutQuery = path.split(/[?#]/, 1)[0] ?? '';
  const segments = withoutQuery.split('/').map((segment) =>
    segment === '' || STATIC_PATH_SEGMENTS.has(segment) ? segment : '{param}'
  );
  return segments.join('/');
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * fetch() with the bounded retry above. `makeInit` is called for every
 * attempt so each one gets a fresh timeout signal. Returns the last
 * response, which may still be a 429 for the caller to report.
 */
export async function fetchWithRateLimitRetry(
  url: string,
  label: string,
  makeInit: () => RequestInit
): Promise<Response> {
  let res = await fetch(url, makeInit());
  for (let attempt = 0; ; attempt++) {
    const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
    const retryable = res.status === 429 || (res.status === 503 && retryAfterMs !== undefined);
    if (!retryable) return res;
    const delay = retryDelayMs(attempt, retryAfterMs);
    if (delay === undefined) return res;
    logger.warn('UniFi asked us to slow down; retrying', { status: res.status, route: routeTemplate(label), delayMs: delay });
    // Releasing the unread body is best-effort: a failure must not stop the
    // retry, but it is recorded (status and error name only, never the body).
    await res.body?.cancel().catch((error: unknown) => {
      logger.debug('Could not cancel the rate-limited response body; retrying anyway', {
        status: res.status,
        error: error instanceof Error ? error.name : typeof error,
      });
    });
    await sleep(delay);
    res = await fetch(url, makeInit());
  }
}
