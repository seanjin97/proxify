# Proxify

Proxify is a trusted local API sidecar for one workload. It listens only on
`127.0.0.1`, maps a provisioned system ID to one exact HTTPS origin, injects an
encrypted operator-managed credential, and streams ordinary HTTP requests and
responses without buffering them.

The HTTP service deliberately has no authentication or management API. Every
process that can reach the instance's loopback listener is trusted equally.
Provisioning is performed by a local CLI against the instance's WAL-mode SQLite
database.

## Requirements and setup

- Node.js 24 LTS
- pnpm 11 (pinned through Corepack)
- A native build toolchain if a prebuilt `better-sqlite3` binary is unavailable

```sh
corepack enable
pnpm install
pnpm build
pnpm link --global
```

The global link exposes the package's `proxify` and `proxifyd` binaries while
keeping them pointed at this checkout. Re-run `pnpm build` after source changes;
the link itself only needs to be created once. If pnpm reports that its global
binary directory is unavailable, run `pnpm setup`, start a new shell, and then
run `pnpm link --global` again.

`pnpm-workspace.yaml` explicitly permits install scripts only for
`better-sqlite3` and `esbuild`.

Choose the database location before the first CLI or daemon invocation:

```sh
export PROXIFY_DB_PATH=/var/lib/proxify/proxify.sqlite
```

On first use, Proxify generates a 32-byte master key in
`$PROXIFY_DB_PATH.key` with mode 0600 and reuses it for later CLI and daemon
invocations. Protect the key file and its containing directory as secrets. For
an existing database whose key is managed externally, continue to supply the
canonical base64-encoded key through `PROXIFY_MASTER_KEY`; Proxify removes its
copy of the environment value after startup and zeroes mutable key buffers on a
best-effort basis.

## Provisioning

```sh
proxify system add billing https://billing.example.com \
  --allow-header X-Tenant-ID
proxify system update billing --origin https://billing-v2.example.com
proxify system disable billing
proxify system enable billing
proxify system list
proxify system remove billing
```

System add, enable, disable, remove, credential set, and credential clear are
idempotent. Repeating `system add` is a no-op only when the normalized
configuration is identical; use `system update` for a change.

Credential plaintext is accepted exclusively on stdin. It is never a CLI flag
and is never included in output. A bearer token can be piped directly:

```sh
printf '%s' "$BILLING_TOKEN" | proxify credential set billing bearer
credential-source basic-json  | proxify credential set billing basic
credential-source api-key-json | proxify credential set billing api-key-header --name X-API-Key
credential-source api-key-json | proxify credential set billing api-key-query --name api_key

proxify credential status billing
proxify credential clear billing
```

Bearer input removes one trailing newline, so `echo "$BILLING_TOKEN"` also
works. The previous `{"token":"..."}` JSON object remains accepted. Basic and
API-key credentials use these JSON schemas:

```json
{"username":"basic username","password":"basic password"}
{"value":"API key value"}
```

Input must be at most 1 MiB. Header credentials reject control characters;
Basic usernames reject colons. API-key header and query names are validated
separately from secret values.

## HTTP interface

```text
ANY /v1/proxy/{systemId}/{path...}
GET /livez
GET /readyz
```

For example, `POST /v1/proxy/billing/invoices?dry_run=true` becomes
`POST https://billing.example.com/invoices?dry_run=true`. The method, raw path,
raw caller query, body stream, upstream status, end-to-end response headers, and
response body are preserved. Proxify never follows redirects and marks requests
non-idempotent at the transport layer to disable automatic retries.

Every non-empty request body must use `application/json` or an
`application/*+json` media type. Upstream responses are never MIME-validated, so
plain-text and binary error responses pass through unchanged.

The default request-header allowlist covers JSON negotiation, content metadata,
caching, conditionals, ranges, preferences, digests, and idempotency keys. A
system can add ordinary API-specific headers with `--allow-header`. Hop-by-hop,
Host, Cookie, Authorization, proxy/forwarding, and credential-controlled headers
are always removed or rejected. Proxify sets `User-Agent: proxify/1.0`.

## Runtime configuration

| Variable | Default | Meaning |
| --- | ---: | --- |
| `PROXIFY_DB_PATH` | `./proxify.sqlite` | Per-instance SQLite database |
| `PROXIFY_PORT` | `8080` | Loopback listener port |
| `PROXIFY_MAX_IN_FLIGHT` | `256` | Global accepted proxy requests; excess receives 503 |
| `PROXIFY_CONNECT_TIMEOUT_MS` | `10000` | Upstream connection timeout |
| `PROXIFY_HEADERS_TIMEOUT_MS` | `30000` | Upstream response-header timeout |
| `PROXIFY_BODY_TIMEOUT_MS` | `300000` | Stream inactivity timeout |
| `PROXIFY_MASTER_KEY` | generated on first use | Optional canonical base64-encoded 32-byte key |

Each origin has an Undici pool capped at 32 connections with pipelining disabled.
The host is not configurable: the daemon always binds `127.0.0.1`. Private
upstream CAs are supported through Node's `NODE_EXTRA_CA_CERTS` environment
variable.

See [operations](docs/operations.md), [security](docs/security.md), and the
[benchmark guide](docs/benchmark.md) for production details.
