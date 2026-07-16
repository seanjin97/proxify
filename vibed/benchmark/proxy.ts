import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import {
  Agent as HttpsAgent,
  createServer as createHttpsServer,
  request as httpsRequest,
} from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

import type { RuntimeConfig } from "../src/config.ts";
import { createProxifyServer } from "../src/server.ts";
import { Store } from "../src/store.ts";

const certificate = readFileSync(new URL("../test/fixtures/cert.pem", import.meta.url), "utf8");
const privateKey = readFileSync(new URL("../test/fixtures/key.pem", import.meta.url), "utf8");
const concurrencyLevels = (process.env.BENCH_CONCURRENCY ?? "1,50,200")
  .split(",")
  .map(Number);
const largeBodyBytes = Number(process.env.BENCH_LARGE_BYTES ?? 8 * 1024 * 1024);

if (
  concurrencyLevels.some((value) => !Number.isInteger(value) || value < 1 || value > 10_000) ||
  !Number.isSafeInteger(largeBodyBytes) ||
  largeBodyBytes < 16
) {
  throw new Error("Invalid benchmark environment settings");
}

interface Measurement {
  route: "direct" | "proxied";
  payload: "small-json" | "large-stream";
  concurrency: number;
  requests: number;
  bodyBytes: number;
  requestsPerSecond: number;
  p50Ms: number;
  p95Ms: number;
  cpuUserMs: number;
  cpuSystemMs: number;
  peakRssBytes: number;
}

function percentile(sorted: number[], fraction: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? 0;
}

async function send(
  route: "direct" | "proxied",
  directPort: number,
  proxyPort: number,
  bodyBytes: number,
  directAgent: HttpsAgent,
  proxyAgent: HttpAgent,
): Promise<void> {
  const direct = route === "direct";
  const request = direct ? httpsRequest : httpRequest;
  const port = direct ? directPort : proxyPort;
  const pathPrefix = direct ? "" : "/v1/proxy/bench";
  const path = `${pathPrefix}/${bodyBytes > 1024 ? "large" : "small"}`;
  await new Promise<void>((resolve, reject) => {
    const outgoing = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        agent: direct ? directAgent : proxyAgent,
        headers: {
          "content-type": "application/json",
          "content-length": bodyBytes,
        },
        ...(direct ? { ca: certificate } : {}),
      },
      (response) => {
        response.resume();
        response.once("end", () => {
          if (response.statusCode !== 200) reject(new Error(`Unexpected ${response.statusCode}`));
          else resolve();
        });
      },
    );
    outgoing.once("error", reject);
    void (async () => {
      const prefix = Buffer.from('{"payload":"');
      const suffix = Buffer.from('"}');
      let remaining = bodyBytes - prefix.length - suffix.length;
      if (!outgoing.write(prefix)) await once(outgoing, "drain");
      const chunk = Buffer.alloc(Math.min(64 * 1024, remaining), 0x78);
      while (remaining > 0) {
        const length = Math.min(chunk.length, remaining);
        if (!outgoing.write(chunk.subarray(0, length))) await once(outgoing, "drain");
        remaining -= length;
      }
      outgoing.end(suffix);
    })().catch(reject);
  });
}

async function measure(
  route: "direct" | "proxied",
  payload: "small-json" | "large-stream",
  concurrency: number,
  requests: number,
  bodyBytes: number,
  directPort: number,
  proxyPort: number,
  directAgent: HttpsAgent,
  proxyAgent: HttpAgent,
): Promise<Measurement> {
  let next = 0;
  const latencies: number[] = [];
  let peakRssBytes = process.memoryUsage().rss;
  const sampler = setInterval(() => {
    peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);
  }, 10);
  const cpuStart = process.cpuUsage();
  const started = performance.now();
  try {
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (true) {
          const index = next;
          next += 1;
          if (index >= requests) return;
          const requestStarted = performance.now();
          await send(route, directPort, proxyPort, bodyBytes, directAgent, proxyAgent);
          latencies.push(performance.now() - requestStarted);
        }
      }),
    );
  } finally {
    clearInterval(sampler);
  }
  const elapsedMs = performance.now() - started;
  const cpu = process.cpuUsage(cpuStart);
  latencies.sort((a, b) => a - b);
  return {
    route,
    payload,
    concurrency,
    requests,
    bodyBytes,
    requestsPerSecond: Number(((requests * 1_000) / elapsedMs).toFixed(2)),
    p50Ms: Number(percentile(latencies, 0.5).toFixed(3)),
    p95Ms: Number(percentile(latencies, 0.95).toFixed(3)),
    cpuUserMs: Number((cpu.user / 1_000).toFixed(2)),
    cpuSystemMs: Number((cpu.system / 1_000).toFixed(2)),
    peakRssBytes,
  };
}

const upstream = createHttpsServer({ cert: certificate, key: privateKey }, async (request, response) => {
  for await (const _chunk of request) {
    // Deliberately consume without buffering to model a streaming upstream.
  }
  response.writeHead(200, { "content-type": "application/json" });
  response.end("{}");
});
upstream.listen(0, "127.0.0.1");
await once(upstream, "listening");
const upstreamAddress = upstream.address();
assert.ok(typeof upstreamAddress === "object" && upstreamAddress !== null);

const directory = await mkdtemp(join(tmpdir(), "proxify-benchmark-"));
const store = new Store(join(directory, "db.sqlite"), randomBytes(32));
store.addSystem({
  id: "bench",
  origin: `https://127.0.0.1:${upstreamAddress.port}`,
  enabled: true,
  allowedHeaders: [],
});
const runtimeConfig: RuntimeConfig = {
  databasePath: join(directory, "db.sqlite"),
  port: 0,
  maxInFlight: 256,
  connectTimeoutMs: 10_000,
  headersTimeoutMs: 30_000,
  bodyTimeoutMs: 300_000,
};
const proxify = createProxifyServer({ config: runtimeConfig, store, upstreamCa: certificate });
proxify.server.listen(0, "127.0.0.1");
await once(proxify.server, "listening");
const proxyAddress = proxify.server.address();
assert.ok(typeof proxyAddress === "object" && proxyAddress !== null);

const directAgent = new HttpsAgent({ keepAlive: true, maxSockets: 32, ca: certificate });
const proxyAgent = new HttpAgent({ keepAlive: true, maxSockets: 256 });
const results: Measurement[] = [];
try {
  for (const concurrency of concurrencyLevels) {
    const smallRequests = Math.max(200, concurrency * 5);
    const largeRequests = Math.max(20, concurrency);
    for (const route of ["direct", "proxied"] as const) {
      results.push(
        await measure(
          route,
          "small-json",
          concurrency,
          smallRequests,
          32,
          upstreamAddress.port,
          proxyAddress.port,
          directAgent,
          proxyAgent,
        ),
      );
      results.push(
        await measure(
          route,
          "large-stream",
          concurrency,
          largeRequests,
          largeBodyBytes,
          upstreamAddress.port,
          proxyAddress.port,
          directAgent,
          proxyAgent,
        ),
      );
    }
  }
  process.stdout.write(`${JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2)}\n`);
} finally {
  directAgent.destroy();
  proxyAgent.destroy();
  await proxify.close();
  store.close();
  await new Promise<void>((resolve, reject) =>
    upstream.close((error) => (error === undefined ? resolve() : reject(error))),
  );
}
