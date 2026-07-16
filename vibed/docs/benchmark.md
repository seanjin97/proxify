# Benchmarking

The benchmark compares a direct local TLS path with the same traffic through
Proxify. It exercises small JSON messages and streamed bodies at 1, 50, and 200
concurrent requests, reporting throughput, p50/p95 latency, process CPU, and peak
RSS as JSON.

```sh
pnpm build
pnpm bench > benchmark-results.json
```

The default large body is 8 MiB. A shorter smoke run can override the body size
or concurrency set:

```sh
BENCH_LARGE_BYTES=262144 BENCH_CONCURRENCY=1,50,200 pnpm bench
```

Run production measurements on the same Node 24 build, CPU limits, network
namespace, certificate chain, and filesystem type intended for deployment. Run
multiple iterations after warm-up and retain raw JSON with host metadata. The
benchmark keeps the direct origin path at 32 TLS connections to match Proxify's
per-origin pool.

Acceptance is based on bounded RSS during large transfers, no sockets left open
after completion, and no material throughput bottleneck from SQLite lookup or
credential decryption. If a regression appears, profile first; likely candidates
are TLS, socket backpressure, and concurrency limits rather than the small
synchronous authenticated lookup.

The checked-in [2026-07-14 baseline](../benchmark/results-2026-07-14.json) records
the full default matrix on the development host. At 200 concurrent 8 MiB streams,
the proxied run sustained 62.72 requests/second with 347,836,416 bytes peak RSS;
the direct run sustained 110.38 requests/second with 261,062,656 bytes peak RSS.
