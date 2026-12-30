# Changelog

All notable changes to this project will be documented in this file. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/).

Per-version release notes for tagged releases are published on the [GitHub Releases page](https://github.com/WYRE-AI/unifi-mcp/releases) - `semantic-release` generates them from commit history at release time.

## [Unreleased]

### Changed

- Raise `engines.node` from `>=20.0.0` to `^20.19.0 || >=22.12.0` to match Vite 7.3.8 (drops declared support for Node 20.0–20.18).

### Security

- Pinned both Dockerfile stages to `node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33`, replacing `node:20-alpine`, to fix CVE-2026-143945.
- Bump vite to 7.3.8 (via vitest ^3.2.7) to fix CVE-2026-140097 / GHSA-p4f5-76q4-ffq7 in the dev server (WYREAI-2194).
- **`cross-spawn` updated to 7.1.2**, which fixes command injection when spawning batch files on Windows
  (critical). It is a transitive dependency; `npm audit fix` moved it (#7).
- **The `zod` override lifted from 4.3.6 to `^4.6.6`** (resolves 4.6.7), which fixes "Zod can exhaust memory while
  validating oversized constrained collections" (affects versions below 4.6.6). The old pin also kept
  `@modelcontextprotocol/sdk` and `zod-to-json-schema` on the affected version (#7).

### Fixed

- **The HTTP transport no longer exits on a malformed request (WYREAI-741).** The request
  target was parsed against the client-supplied `Host` header, and a value that does not parse
  (or a target such as `//`) threw inside the request listener before authentication. The
  target is now parsed against a fixed base, so `Host` is no longer consulted, and a target
  that still cannot be parsed gets a `400` JSON response while the server keeps running.

- **Rate-limited requests are retried once and say how long to wait.** A request that gets
  HTTP 429, or a 503 with `Retry-After`, is retried once when UniFi sends a `Retry-After` of at
  most 10 s, after waiting that long; each attempt gets its own timeout. With no `Retry-After`,
  or a longer one, the error is returned at once (no invented backoff). The tool error says
  `Try again in N s.` (60 s when UniFi sends no `Retry-After`), and
  `UniFiRateLimitError.retryAfterSeconds` holds the same N (at least 1). The retry
  warning logs the route template (for example `/v1/hosts/{param}`), never the concrete host or
  SD-WAN config ID, and a failure to release the unread 429 body is logged at debug level with
  the status instead of being swallowed.

### Added

- Initial v1 release: 9 read-only tools covering every dedicated read operation on the UniFi Cloud Site Manager API (sites, hosts, devices, ISP/WAN metrics, SD-WAN configs and status). Static `X-API-Key` authentication against a UI.com account - no OAuth. Deliberately targets the Cloud Site Manager API only; the local per-controller Network API (client-level detail, VLANs/WLANs/firewall rules, which the cloud API does not expose as dedicated operations) is out of scope for this connector by design. The live spec (`developer.ui.com/site-manager/v1.0.0/openapi.json`, fetched directly) defines a 10th path, `/v1/connector/consoles/{id}/*path` - a generic reverse-proxy into a console's local API, documented as accepting GET/POST/PUT/PATCH/DELETE - which this connector's code deliberately never calls (structurally verified: no such call exists anywhere in `src/`). Whether UI.com's backend actually enforces "read-only" server-side against that path is a separate, unverified claim - WYRE has not tested a write call against it. See README's Scope and Authentication sections for the full two-tier explanation.

### Changed

- Release images are now signed with cosign keyless signing (Sigstore, GitHub OIDC), by digest. The release workflow pin moves to `WYRE-AI/reusable-workflows@4c8ca03`, and the caller grants `actions: read` where it was missing. See "Verifying the image" in the README.
- Declared Node 20 support is removed: `engines.node` is now `>=22.12.0` (was `^20.19.0 || >=22.12.0`; Node 20 is end of life). The Docker image now builds and runs on `node:26-alpine` (was `node:20-alpine`), and CI tests on Node 22.x and 26.x.

