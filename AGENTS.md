# Repository guidance

## Toolchain and module conventions

- Use Node.js 24 LTS and pnpm 11. The project pins pnpm through the
  `packageManager` field; do not introduce npm or yarn lockfiles.
- This package is ESM-only (`"type": "module"`). Relative imports in TypeScript
  source, tests, and benchmarks must use explicit `.ts` extensions.
  `rewriteRelativeImportExtensions` rewrites runtime output to `.js` during the
  production build.
- Use `pnpm check`, `pnpm build`, and `pnpm test` for verification. Integration
  tests bind loopback HTTP/TLS ports, so restricted sandboxes may require local
  networking approval.
- pnpm 11 dependency build permissions live in `pnpm-workspace.yaml`. Keep the
  allowlist narrow.

## Architectural invariants

- Keep the daemon on `node:http`. It needs the untouched request target and
  explicit CONNECT, upgrade, and client-error handling; an Express router would
  obscure the path-confusion boundary while adding little value.
- The public listener is always `127.0.0.1`. There is no caller authentication
  and there must be no HTTP management or secret-reading endpoint.
- Upstream transport uses one Undici pool per authenticated exact HTTPS origin,
  32 connections, pipelining disabled, no redirects, and requests marked
  non-idempotent to prevent transport retries.
- Preserve streaming and backpressure in both directions. Do not introduce a
  body parser, whole-body buffer, or application-level request/response size
  limit. Only CLI credential stdin has a 1 MiB limit.
- Keep generated errors generic. Never include target URLs, TLS/database error
  text, credentials, or unknown CLI argument values in HTTP responses or CLI
  output.

## Security and storage invariants

- Normalize and validate an origin before storage, including checking the raw
  input so WHATWG URL dot-segment normalization cannot hide an embedded path.
- Reject ambiguous proxy targets, caller credential overrides (including
  semicolon-separated query parameters), blocked headers, CONNECT, TRACE, and
  upgrades before selecting an upstream pool.
- Every system—including a credential-free system—has an AES-256-GCM encrypted
  authenticated payload. AAD covers format version, system ID, normalized
  origin, credential type/name, enabled state, and allowed headers. Metadata
  changes must decrypt and re-encrypt inside the same SQLite transaction.
- Validate credentials again at the Store boundary, even if the CLI already
  validated stdin. Plaintext is stdin-only and mutable secret/key buffers should
  be zeroed in `finally` blocks where possible.
- `/readyz` forces a fresh encrypted-canary check. The proxy hot path caches the
  canary result for no more than one second, then authenticates the selected
  system record on every request. This reduced measured Store lookup cost from
  roughly 43 µs to 23 µs while retaining prompt canary failure detection.
- SQLite uses WAL mode, a five-second busy timeout, and immediate transactions
  where a read-before-insert must be idempotent across concurrent CLI processes.
  Never advise copying only the main database while it is active.

## Verification expectations

- Extend unit tests for URL/path parsing, header filtering, MIME validation,
  encryption AAD, and credential input whenever those policies change.
- Extend the local TLS integration suite for proxy behavior. It intentionally
  tests supported methods, all credential modes, streaming, saturation,
  redirects, non-JSON upstream errors, timeout behavior, invalid TLS, atomic hot
  replacement, and protocol rejection.
- Run `pnpm bench` after hot-path or streaming changes. Keep dated raw results in
  `benchmark/` and document the host environment; compare direct and proxied
  traffic at concurrency 1, 50, and 200.
