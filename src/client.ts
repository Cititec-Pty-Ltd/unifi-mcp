import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { logger } from './utils/logger.js';
import { fetchWithRateLimitRetry, retryAfterSecondsOf } from './rate-limit.js';
import { UniFiApiError, UniFiAuthError, UniFiConsoleOfflineError, UniFiRateLimitError } from './types.js';
import type {
  GetIspMetricsParams,
  IspMetricEntry,
  ListDevicesParams,
  ListHostsParams,
  ListSitesParams,
  PagedResponse,
  QueryIspMetricsParams,
  QueryIspMetricsResult,
  SingleResponse,
  UniFiCredentials,
  UniFiDeviceHostGroup,
  UniFiHost,
  UniFiSdWanConfig,
  UniFiSdWanConfigStatus,
  UniFiSdWanConfigSummary,
  UniFiSite,
} from './types.js';

export const BASE_URL = 'https://api.ui.com';

/** Wait reported for a 429 without Retry-After. Never used as a delay. */
const DEFAULT_RETRY_AFTER_SECONDS = 60;

// Request-scoped credential store. In gateway mode the HTTP layer runs each
// request inside runWithCredentials({apiKey}); getCredentials() reads from
// it. Falls back to process.env for stdio/single-tenant mode.
const credStore = new AsyncLocalStorage<UniFiCredentials>();

export function runWithCredentials<T>(creds: UniFiCredentials, fn: () => T): T {
  return credStore.run(creds, fn);
}

export function getCredentials(): UniFiCredentials | null {
  const scoped = credStore.getStore();
  if (scoped?.apiKey) return scoped;
  const apiKey = process.env.UNIFI_API_KEY;
  if (!apiKey) {
    logger.warn('Missing credentials', { hasApiKey: !!apiKey });
    return null;
  }
  return { apiKey };
}

function buildQuery(params: Record<string, unknown> = {}): URLSearchParams {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const v of value) qs.append(key, String(v));
      continue;
    }
    qs.append(key, String(value));
  }
  return qs;
}

async function request<T>(
  creds: UniFiCredentials,
  method: 'GET' | 'POST',
  path: string,
  options: { query?: Record<string, unknown>; body?: unknown; timeoutMs?: number } = {}
): Promise<T> {
  const qs = options.query ? buildQuery(options.query).toString() : '';
  const url = `${BASE_URL}${path}${qs ? `?${qs}` : ''}`;
  // A short 429 is retried (bounded, honouring Retry-After) inside
  // fetchWithRateLimitRetry; each attempt gets its own timeout.
  const res = await fetchWithRateLimitRetry(url, path, () => ({
    method,
    headers: {
      'X-API-Key': creds.apiKey,
      Accept: 'application/json',
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
  }));

  // 401 (invalid/revoked API key) and 429 (rate-limited) are distinct
  // failure modes with distinct remediations - grouping them under one
  // generic auth-error class hides a transient rate limit behind a message
  // that reads like a bad/expired key.
  if (res.status === 401) {
    throw new UniFiAuthError(`UniFi rejected the API key (HTTP 401): ${path}`);
  }
  if (res.status === 429) {
    // Same N in the message and in retryAfterSeconds, at least 1; 60 s when
    // UniFi sends no Retry-After (its connector limit is per minute).
    const retryAfterSeconds = retryAfterSecondsOf(res) ?? DEFAULT_RETRY_AFTER_SECONDS;
    throw new UniFiRateLimitError(
      `UniFi rate-limited the request (HTTP 429): ${path}. Try again in ${retryAfterSeconds} s.`,
      retryAfterSeconds
    );
  }
  if (!res.ok) {
    throw new UniFiApiError(`UniFi ${path} failed: HTTP ${res.status}`, res.status);
  }
  return (await res.json()) as T;
}

async function doGet<T>(
  creds: UniFiCredentials,
  path: string,
  query?: Record<string, unknown>
): Promise<T> {
  return request<T>(creds, 'GET', path, { query });
}

async function doPost<T>(creds: UniFiCredentials, path: string, body: unknown): Promise<T> {
  return request<T>(creds, 'POST', path, { body });
}

// ---------------------------------------------------------------------
// Sites
// ---------------------------------------------------------------------

/** GET /v1/sites - all sites (from hosts running the UniFi Network application) visible to this API key's UI.com account. */
export async function listSites(
  creds: UniFiCredentials,
  params: ListSitesParams = {}
): Promise<PagedResponse<UniFiSite>> {
  return doGet(creds, '/v1/sites', { ...params });
}

// ---------------------------------------------------------------------
// Hosts
// ---------------------------------------------------------------------

/** GET /v1/hosts - all hosts (consoles / network servers) associated with this API key's UI.com account. */
export async function listHosts(
  creds: UniFiCredentials,
  params: ListHostsParams = {}
): Promise<PagedResponse<UniFiHost>> {
  const res = await doGet<PagedResponse<UniFiHost>>(creds, '/v1/hosts', { ...params });
  if (Array.isArray(res?.data)) for (const host of res.data) rememberOwnership(creds, host);
  return res;
}

/** GET /v1/hosts/{id} - detailed information about a specific host. */
export async function getHost(creds: UniFiCredentials, id: string): Promise<SingleResponse<UniFiHost>> {
  const res = await doGet<SingleResponse<UniFiHost>>(creds, `/v1/hosts/${encodeURIComponent(id)}`);
  rememberOwnership(creds, res?.data);
  return res;
}

/** Pages followed by listAllHosts: far more than any real account needs, so a bad token cannot loop forever. */
const MAX_HOST_PAGES = 20;

/**
 * Every host on the account. Normally one request; follows nextToken when the
 * API splits the list. `complete` is false if the page limit was reached.
 */
export async function listAllHosts(creds: UniFiCredentials): Promise<{ hosts: UniFiHost[]; complete: boolean }> {
  const hosts: UniFiHost[] = [];
  const seenTokens = new Set<string>();
  let nextToken: string | undefined;
  for (let page = 0; page < MAX_HOST_PAGES; page++) {
    const res = await listHosts(creds, nextToken ? { nextToken } : {});
    if (!Array.isArray(res?.data)) throw new UniFiApiError('UniFi /v1/hosts returned no host list');
    hosts.push(...res.data);
    nextToken = res.nextToken || undefined;
    if (!nextToken || res.data.length === 0) return { hosts, complete: true };
    if (seenTokens.has(nextToken)) break;
    seenTokens.add(nextToken);
  }
  return { hosts, complete: false };
}

/**
 * Whether a host is connected to UniFi's cloud, from its reportedState.state:
 * true, false, or undefined when UniFi reports no state for it.
 */
export function hostOnline(host: UniFiHost): boolean | undefined {
  const state = host.reportedState?.state;
  if (typeof state !== 'string' || state === '') return undefined;
  return state.toLowerCase() === 'connected';
}

// Host ownership seen in unifi_list_hosts / unifi_get_host responses, used only
// to explain a connector 403. Filled passively - no request is ever made just
// to look it up. Keyed by a hash of the API key (never the key itself) and the
// host ID, because in gateway mode one process serves several accounts and a
// console owned by one account can be only shared with another.
const hostOwnership = new Map<string, boolean>();
const MAX_REMEMBERED_HOSTS = 2000;

function ownershipKey(creds: UniFiCredentials, hostId: string): string {
  const account = createHash('sha256').update(creds.apiKey).digest('hex').slice(0, 16);
  return `${account}:${hostId}`;
}

function rememberOwnership(creds: UniFiCredentials, host: UniFiHost | undefined): void {
  if (!host || typeof host.id !== 'string' || typeof host.owner !== 'boolean') return;
  const key = ownershipKey(creds, host.id);
  hostOwnership.delete(key);
  hostOwnership.set(key, host.owner);
  if (hostOwnership.size > MAX_REMEMBERED_HOSTS) {
    const oldest = hostOwnership.keys().next().value;
    if (oldest !== undefined) hostOwnership.delete(oldest);
  }
}

/** The host's `owner` flag from an earlier hosts response for these credentials, or undefined if not seen. */
export function knownHostOwnership(creds: UniFiCredentials, hostId: string): boolean | undefined {
  return hostOwnership.get(ownershipKey(creds, hostId));
}

/** Test hook: forget remembered host ownership. */
export function resetHostOwnershipCache(): void {
  hostOwnership.clear();
}

// ---------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------

/** GET /v1/devices - UniFi devices managed by hosts this API key's account owns or super-admins, grouped by host. */
export async function listDevices(
  creds: UniFiCredentials,
  params: ListDevicesParams = {}
): Promise<PagedResponse<UniFiDeviceHostGroup>> {
  const { hostIds, ...rest } = params;
  return doGet(creds, '/v1/devices', { 'hostIds[]': hostIds, ...rest });
}

// ---------------------------------------------------------------------
// ISP Metrics - WAN/ISP health and traffic. 5-minute intervals are kept for
// at least 24h, 1-hour intervals for at least 30 days.
// ---------------------------------------------------------------------

/** GET /v1/isp-metrics/{type} - ISP metrics for every site linked to this API key's account. */
export async function getIspMetrics(
  creds: UniFiCredentials,
  type: '5m' | '1h',
  params: GetIspMetricsParams = {}
): Promise<SingleResponse<IspMetricEntry[]> & { data: IspMetricEntry[] }> {
  return doGet(creds, `/v1/isp-metrics/${encodeURIComponent(type)}`, { ...params });
}

/** POST /v1/isp-metrics/{type}/query - ISP metrics scoped to specific host/site pairs and time ranges. Read-only despite the verb: a filtered query, not a mutation. */
export async function queryIspMetrics(
  creds: UniFiCredentials,
  type: '5m' | '1h',
  params: QueryIspMetricsParams
): Promise<SingleResponse<QueryIspMetricsResult>> {
  return doPost(creds, `/v1/isp-metrics/${encodeURIComponent(type)}/query`, params);
}

// ---------------------------------------------------------------------
// SD-WAN Configs
// ---------------------------------------------------------------------

/** GET /v1/sd-wan-configs - all SD-WAN configurations associated with this API key's account. */
export async function listSdWanConfigs(
  creds: UniFiCredentials
): Promise<SingleResponse<UniFiSdWanConfigSummary[]> & { data: UniFiSdWanConfigSummary[] }> {
  return doGet(creds, '/v1/sd-wan-configs');
}

/** GET /v1/sd-wan-configs/{id} - full topology (hubs, spokes, routes, settings) for one SD-WAN configuration. */
export async function getSdWanConfig(
  creds: UniFiCredentials,
  id: string
): Promise<SingleResponse<UniFiSdWanConfig>> {
  return doGet(creds, `/v1/sd-wan-configs/${encodeURIComponent(id)}`);
}

/** GET /v1/sd-wan-configs/{id}/status - deployment status (progress, errors, per-hub/spoke WAN health) for one SD-WAN configuration. */
export async function getSdWanConfigStatus(
  creds: UniFiCredentials,
  id: string
): Promise<SingleResponse<UniFiSdWanConfigStatus>> {
  return doGet(creds, `/v1/sd-wan-configs/${encodeURIComponent(id)}/status`);
}

// ---------------------------------------------------------------------
// Network application (local per-console API), read-only, via the
// Site Manager connector proxy: /v1/connector/consoles/{id}/...
//
// Only GET is ever sent, and only to the fixed paths the tools in
// tools/network.ts build - there is no caller-supplied wildcard path.
// The connector allows 100 requests/minute per console, a 25 s upstream
// timeout and a 10 MB response cap; consoles need firmware >= 5.0.3.
// ---------------------------------------------------------------------

/**
 * The Network OpenAPI spec's server URL includes `/proxy/`, while the
 * connector's own example omits it. Try the spec's form first and fall
 * back to the other only when the first returns 404.
 */
export const NETWORK_CONNECTOR_PREFIXES = ['proxy/network/integration', 'network/integration'] as const;

/** GET a path on a console's local Network API (e.g. `/v1/sites`) through the cloud connector. */
export async function networkGet<T>(
  creds: UniFiCredentials,
  consoleId: string,
  path: string,
  query?: Record<string, unknown>
): Promise<T> {
  if (!path.startsWith('/v1/')) {
    throw new Error(`Network API path must start with /v1/: ${path}`);
  }
  const base = `/v1/connector/consoles/${encodeURIComponent(consoleId)}`;
  const get = async (prefix: string): Promise<T> => {
    const fullPath = `${base}/${prefix}${path}`;
    try {
      return await request<T>(creds, 'GET', fullPath, { query, timeoutMs: 30_000 });
    } catch (err) {
      // A 403 is about access to the console, not the path form: it is
      // terminal, never retried with the other prefix, and never changes the
      // remembered prefix.
      if (err instanceof UniFiApiError && err.status === 403) {
        throw new UniFiApiError(connectorForbiddenMessage(fullPath, knownHostOwnership(creds, consoleId)), 403);
      }
      throw err;
    }
  };
  // Once a prefix has worked for a console, use only that one: a 404 then
  // means the resource itself was not found, and the fallback would only
  // spend another request of the console's 100/minute.
  const known = workingPrefix.get(consoleId);
  if (known) {
    try {
      return await get(known);
    } catch (err) {
      throw await explainNotFound(creds, consoleId, err);
    }
  }
  let lastError: unknown;
  for (const prefix of NETWORK_CONNECTOR_PREFIXES) {
    try {
      const result = await get(prefix);
      rememberPrefix(consoleId, prefix);
      return result;
    } catch (err) {
      lastError = err;
      if (!(err instanceof UniFiApiError && err.status === 404)) throw err;
    }
  }
  throw await explainNotFound(creds, consoleId, lastError);
}

/**
 * The connector answers 404 both for an unknown ID and for a console that is
 * offline. Looks the host up once (Site Manager API, which works while the
 * console is offline) and returns an error that says which it is. Any other
 * error, and a 404 whose host lookup fails, is returned unchanged.
 */
async function explainNotFound(creds: UniFiCredentials, consoleId: string, err: unknown): Promise<unknown> {
  if (!(err instanceof UniFiApiError && err.status === 404)) return err;
  let host: UniFiHost | undefined;
  try {
    host = (await getHost(creds, consoleId))?.data;
  } catch (lookupError) {
    logger.debug('Could not check the console state after a 404', {
      error: lookupError instanceof Error ? lookupError.name : typeof lookupError,
    });
    return err;
  }
  if (!host) return err;
  const online = hostOnline(host);
  if (online === false) {
    return new UniFiConsoleOfflineError(
      `console offline since ${isoTimestamp(host.lastConnectionStateChange) ?? 'an unknown time'}. ` +
        'Its Network application cannot be read until it reconnects; unifi_list_offline and unifi_get_host still work. ' +
        `(${err.message})`,
      404
    );
  }
  if (online === true) {
    return new UniFiApiError(`${err.message}. The console is online, so check the site and other IDs in the request.`, 404);
  }
  return err;
}

/** A vendor timestamp, only if it looks like one (this goes in an error message, outside the untrusted-data wrapper). */
function isoTimestamp(value: unknown): string | undefined {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:?\d{2})$/.test(value) ? value : undefined;
}

// ---------------------------------------------------------------------
// The console's OLDER Network API, for what the official one lacks (port
// VLANs, port names, a client's port). GET only, four fixed endpoints.
// Records hold secrets: callers must pick fields, never return a record
// (see tools/port-vlans.ts).
// ---------------------------------------------------------------------

export type OlderNetworkEndpoint = 'stat/device' | 'stat/sta' | 'rest/networkconf' | 'rest/portconf';

/** Answers that mean the older API is not served any more, as opposed to busy (429) or failing (5xx). */
const OLDER_API_GONE = new Set([400, 401, 403, 404, 405, 410, 501]);

function olderApiUnavailable(endpoint: OlderNetworkEndpoint, detail: string): UniFiApiError {
  return new UniFiApiError(
    `The console's older Network API did not answer as expected (${endpoint}: ${detail}). Ubiquiti does not document this API ` +
      'through the cloud connector, so it may have been removed or changed. Switch port VLANs and client ports are not ' +
      'available any other way; the other unifi_network_* tools use the official API and are not affected.'
  );
}

/** GET one list from a console's older Network API. `site` is the site's internalReference (see siteReference). */
export async function olderNetworkGet(
  creds: UniFiCredentials,
  consoleId: string,
  site: string,
  endpoint: OlderNetworkEndpoint
): Promise<unknown[]> {
  const path =
    `/v1/connector/consoles/${encodeURIComponent(consoleId)}/proxy/network/api/s/${encodeURIComponent(site)}/${endpoint}`;
  let body: { meta?: { rc?: unknown }; data?: unknown } | null;
  try {
    body = await request(creds, 'GET', path, { timeoutMs: 30_000 });
  } catch (err) {
    if (err instanceof SyntaxError) throw olderApiUnavailable(endpoint, 'the answer was not JSON');
    if (err instanceof UniFiAuthError) throw olderApiUnavailable(endpoint, 'HTTP 401');
    if (err instanceof UniFiApiError && err.status !== undefined && OLDER_API_GONE.has(err.status)) {
      const explained = await explainNotFound(creds, consoleId, err);
      if (explained instanceof UniFiConsoleOfflineError) throw explained;
      throw olderApiUnavailable(endpoint, `HTTP ${err.status}`);
    }
    throw err;
  }
  if (body?.meta?.rc !== 'ok' || !Array.isArray(body.data)) {
    throw olderApiUnavailable(endpoint, 'the answer had an unknown form');
  }
  return body.data;
}

const siteReferences = new Map<string, string>();
const MAX_REMEMBERED_SITES = 2000;
const SITE_PAGE_SIZE = 200;
const MAX_SITE_PAGES = 25;

/**
 * The name the older API uses for a site (`internalReference`), from the
 * official site list. Remembered, as it never changes for a site.
 */
export async function siteReference(creds: UniFiCredentials, consoleId: string, siteId: string): Promise<string> {
  const key = ownershipKey(creds, `${consoleId}/${siteId}`);
  const known = siteReferences.get(key);
  if (known) return known;
  let site: { id?: unknown; internalReference?: unknown } | undefined;
  let offset = 0;
  for (let page = 0; ; page++) {
    // Not the same as "not on this console": the rest of the list was never read.
    if (page === MAX_SITE_PAGES) {
      throw new UniFiApiError(`That site is not among the first ${offset} sites on this console, and no more were read`);
    }
    const res = await networkGet<{ data?: Array<{ id?: unknown; internalReference?: unknown }>; totalCount?: unknown }>(
      creds,
      consoleId,
      '/v1/sites',
      { offset, limit: SITE_PAGE_SIZE }
    );
    const sites = Array.isArray(res?.data) ? res.data : [];
    site = sites.find((s) => s?.id === siteId);
    offset += sites.length;
    const more = typeof res?.totalCount === 'number' ? offset < res.totalCount : sites.length === SITE_PAGE_SIZE;
    if (site || sites.length === 0 || !more) break;
  }
  if (!site) throw new UniFiApiError('That site is not on this console; use an ID from unifi_network_list_sites');
  const reference = site.internalReference;
  if (typeof reference !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(reference)) {
    throw new UniFiApiError('UniFi returned no usable internal reference for this site');
  }
  if (siteReferences.size >= MAX_REMEMBERED_SITES) siteReferences.clear();
  siteReferences.set(key, reference);
  return reference;
}

/** Forget remembered site references (tests only). */
export function resetSiteReferenceCache(): void {
  siteReferences.clear();
}

const SITE_MANAGER_STILL_WORKS =
  'Site Manager tools (unifi_list_hosts, unifi_list_devices, unifi_get_isp_metrics...) still work.';

/**
 * Explains a connector 403. `owner` is the host's `owner` flag when a hosts
 * response for the same credentials has shown it, else undefined.
 */
export function connectorForbiddenMessage(path: string, owner: boolean | undefined): string {
  const head = `UniFi refused access to this console's Network application (HTTP 403: GET ${path}).`;
  if (owner === true) {
    return (
      `${head} The API key's UI.com account owns this console, so ownership is not the cause: ` +
      "check the API key's permissions and that the console is online and on firmware 5.0.3 or later. " +
      SITE_MANAGER_STILL_WORKS
    );
  }
  const ownership =
    owner === false
      ? "The cloud connector only works for consoles owned by the API key's UI.com account; this console is not owned by it (unifi_list_hosts shows owner: false), so it is shared with the account as an admin."
      : "The cloud connector only works for consoles owned by the API key's UI.com account; this console is likely shared with it as an admin, not owned (owner: false in unifi_list_hosts confirms this).";
  return (
    `${head} ${ownership} ${SITE_MANAGER_STILL_WORKS} ` +
    "Fix: transfer the console's ownership to the key's account, or use the console's local Network API."
  );
}

/** The connector prefix that last worked for each console (bounded, oldest dropped first). */
const workingPrefix = new Map<string, (typeof NETWORK_CONNECTOR_PREFIXES)[number]>();
const MAX_REMEMBERED_CONSOLES = 500;

function rememberPrefix(consoleId: string, prefix: (typeof NETWORK_CONNECTOR_PREFIXES)[number]): void {
  workingPrefix.delete(consoleId);
  workingPrefix.set(consoleId, prefix);
  if (workingPrefix.size > MAX_REMEMBERED_CONSOLES) {
    const oldest = workingPrefix.keys().next().value;
    if (oldest !== undefined) workingPrefix.delete(oldest);
  }
}

/** Test hook: forget the remembered prefixes. */
export function resetNetworkPrefixCache(): void {
  workingPrefix.clear();
}
