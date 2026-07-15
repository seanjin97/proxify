# Security model

Proxify assumes every process that can connect to its loopback port is one
trusted workload. There is intentionally no caller authentication. It is not a
multi-tenant authorization boundary and must not be exposed on a non-loopback
interface.

Each system grants origin-wide access: the workload may use any ordinary method
and unambiguous path at the registered origin. Least privilege must therefore be
enforced by the upstream credential itself. A compromised workload can exercise
all permissions held by that credential; request signing would not change that
fact.

## Request boundary

Proxify rejects CONNECT, TRACE, protocol upgrades, absolute-form targets,
authority-like paths, encoded routing IDs, encoded path delimiters, dot segments,
backslashes, control bytes, and malformed percent escapes. The upstream authority
is selected only from the authenticated database record. Host, Authorization,
Cookie, hop-by-hop, proxy, and forwarding headers supplied by callers do not cross
the boundary. A caller value for the active credential header or query parameter
is rejected rather than silently replaced.

Redirects are returned to the caller and are not followed. Requests are not
retried. Request and response bodies use backpressure-aware streams with no
application size limit or whole-body buffer.

## Encrypted records

The master key is exactly 32 bytes. On first use, Proxify generates it in a
mode-0600 file beside the database; `PROXIFY_MASTER_KEY` accepts the canonical
base64 representation for an existing externally managed database. Every system
record uses a random 32-byte salt, HKDF-SHA256 record key, random 96-bit nonce,
and AES-256-GCM. Associated data covers the crypto format, system ID, normalized
origin, credential type, injection name, enabled state, and additional allowed
headers. Even credential-free system records carry an authenticated encrypted
payload, preventing direct origin or policy tampering from becoming an upstream
connection.

Origin and policy changes decrypt and re-encrypt inside one SQLite transaction.
Moving ciphertext between systems, changing its origin/type/name/policy, changing
the key, or modifying ciphertext causes authentication failure. An independent
encrypted canary gates readiness.

### At-rest threat model

Record encryption protects credential plaintext when an attacker obtains only
the SQLite database (including a snapshot, backup, or WAL) without the master
key. Database metadata remains visible, including system IDs and origins,
credential types and injection names, enabled state, allowed headers, and update
timestamps. Encryption does not prevent deletion, rollback, or corruption of the
database; authenticated records and the canary make unauthorized modification
detectable when the key remains secret.

The generated `<database path>.key` sidecar is stored beside the database under
the same operating-system identity. An attacker who can read files as that user
will normally be able to read both the database and its master key, decrypt
credentials, and forge authenticated records. The same applies when an
externally managed `PROXIFY_MASTER_KEY` is exposed. Full access to the Proxify
user account, process memory, or host is therefore outside this at-rest
encryption boundary and is treated as a successful system compromise.

Keep database exports and backups separate from the key when database-only
disclosure protection is required. Encryption is defense in depth for accidental
database-file exposure; it is not a substitute for filesystem permissions,
isolating the Proxify operating-system identity, or securing the host.

Plaintext exists transiently in process memory only. Mutable key, decrypted
plaintext, serialization, and Basic-encoding buffers are overwritten on a
best-effort basis. JavaScript strings, garbage-collected heap copies, TLS buffers,
kernel socket buffers, and upstream behavior cannot be zeroized or controlled.
Registered upstreams must be trusted not to reflect injected credentials in a
response. Proxify cannot prevent a deliberately malicious upstream from doing so.
