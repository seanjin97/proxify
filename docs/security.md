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

`PROXIFY_MASTER_KEY` must decode canonically to exactly 32 bytes. Every system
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

Plaintext exists transiently in process memory only. Mutable key, decrypted
plaintext, serialization, and Basic-encoding buffers are overwritten on a
best-effort basis. JavaScript strings, garbage-collected heap copies, TLS buffers,
kernel socket buffers, and upstream behavior cannot be zeroized or controlled.
Registered upstreams must be trusted not to reflect injected credentials in a
response. Proxify cannot prevent a deliberately malicious upstream from doing so.
