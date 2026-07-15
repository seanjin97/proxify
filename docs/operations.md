# Operations

## Startup and readiness

Provisioning may happen before startup or while the daemon is serving. The CLI
uses atomic transactions, a five-second SQLite busy timeout, and WAL mode, so a
successful change is visible to the next request without a restart. Credential
replacement, enable/disable, origin changes, and header-policy changes never
expose a partially updated record.

`GET /livez` reports 200 once the HTTP process can answer. `GET /readyz` reports
200 only when the database canary authenticates with the supplied master key.
A missing or wrong key, missing canary, unsupported schema, or corrupt canary
returns a generic 503. Proxy traffic also receives a generic 503; no crypto or
database details are returned. Readiness always performs a fresh canary check;
the request hot path caches that result for at most one second and still
authenticates the selected system record on every request.

Start the daemon after setting a restrictive umask and selecting the database path:

```sh
umask 077
node dist/daemon.js
```

The entry points set `umask 077` themselves. The generated master-key file is
created with mode 0600, and Proxify best-effort chmods the database, WAL, and
shared-memory files to mode 0600. The containing directory should also be owned
and accessible only by the Proxify/provisioning identity.

The daemon handles SIGINT and SIGTERM by stopping the listener and closing all
upstream pools. Configuration for deleted or moved origins is reconciled every
30 seconds so stale pools are closed.

## Database lifecycle

Use one database per Proxify instance; do not place it on a shared volume used by
replicas. The generated master key is stored at `<database path>.key`. Treat it
as a secret and include it in recovery planning: access to both the key and
database exposes stored credentials, while losing the key requires
reprovisioning.

Do not copy only the main database while it is active because committed state
may be in the WAL. Use SQLite's online backup mechanism, or stop both the daemon
and provisioning writers before copying the database, its WAL/SHM files, and
the master-key file.

The master key has no v1 rotation procedure. Losing or changing it requires
creating a new database and reprovisioning every system and credential. Database
corruption has the same recovery path. Never edit security-relevant columns with
SQLite tools: authenticated record metadata will reject the result before an
upstream connection is selected.

## Networking and TLS

The surrounding host, pod, or task policy must:

1. prevent the workload from bypassing Proxify;
2. allow the workload to reach Proxify over loopback;
3. allow Proxify to reach only intended upstream networks.

Origin registration accepts only exact HTTPS origins without user info, a path,
query, or fragment. Certificate verification uses Node's normal trust store.
Set `NODE_EXTRA_CA_CERTS` before process startup for a private CA; invalid TLS
fails closed with 502.

## Timeouts, saturation, and errors

Connection, response-header, and inactivity failures produce generic gateway
errors. The inactivity deadline applies to stalled streaming traffic, not total
transfer duration. Requests above the global in-flight limit receive 503 without
being queued by Proxify. Undici may queue within an origin's 32-connection pool,
bounded by that global limit.

Upstream status codes and response bodies—including non-JSON errors—pass through.
Generated responses contain only stable error codes and never include the target
URL, database errors, TLS diagnostics, or credential material.

Proxify logs only its loopback listen address by default. Operators should scan
application logs, crash capture, CLI output, the SQLite database, WAL/SHM files,
and generated HTTP errors as part of secret-handling validation. An API key in a
query string can appear in upstream infrastructure logs and should be used only
when no header-based alternative exists.
