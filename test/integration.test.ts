import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";

import type { RuntimeConfig } from "../src/config.ts";
import { createProxifyServer, type ProxifyServer } from "../src/server.ts";
import { Store } from "../src/store.ts";

const certificate = readFileSync(new URL("fixtures/cert.pem", import.meta.url), "utf8");
const privateKey = readFileSync(new URL("fixtures/key.pem", import.meta.url), "utf8");

interface Response {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

let upstream: HttpsServer;
let upstreamOrigin: string;
let store: Store;
let proxy: ProxifyServer;
let proxyPort: number;
let hits = 0;
let releaseHold: (() => void) | undefined;
let holdStarted: Promise<void>;
let markHoldStarted: (() => void) | undefined;

function config(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    databasePath: "unused-in-server-tests.sqlite",
    port: 0,
    maxInFlight: 32,
    connectTimeoutMs: 1_000,
    headersTimeoutMs: 1_000,
    bodyTimeoutMs: 1_000,
    ...overrides,
  };
}

async function listenProxy(instance: ProxifyServer): Promise<number> {
  instance.server.listen(0, "127.0.0.1");
  await once(instance.server, "listening");
  const address = instance.server.address();
  assert.ok(typeof address === "object" && address !== null);
  return address.port;
}

function request(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {},
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const body = options.body;
    const headers = { ...(options.headers ?? {}) };
    if (body !== undefined && headers["content-length"] === undefined) {
      headers["content-length"] = String(Buffer.byteLength(body));
    }
    const outgoing = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: options.method ?? "GET",
        headers,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.once("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    outgoing.once("error", reject);
    outgoing.end(body);
  });
}

function rawRequest(port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(payload));
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.once("error", reject);
  });
}

before(async () => {
  holdStarted = new Promise((resolve) => {
    markHoldStarted = resolve;
  });
  upstream = createHttpsServer({ cert: certificate, key: privateKey }, async (request, response) => {
    hits += 1;
    if (request.url === "/redirect") {
      response.writeHead(302, { location: "/final", "x-upstream": "redirect" });
      response.end("redirect-body");
      return;
    }
    if (request.url === "/nonjson-error") {
      response.writeHead(418, { "content-type": "text/plain", "x-upstream": "error" });
      response.end("plain teapot");
      return;
    }
    if (request.url === "/slow-headers") {
      await new Promise((resolve) => setTimeout(resolve, 1_250));
      if (!response.destroyed) response.end("late");
      return;
    }
    if (request.url === "/hold") {
      markHoldStarted?.();
      await new Promise<void>((resolve) => {
        releaseHold = resolve;
      });
      response.setHeader("content-type", "application/json");
      response.end("{}");
      return;
    }
    if (request.url === "/stream-timing") {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.write("first");
      await new Promise((resolve) => setTimeout(resolve, 80));
      response.end("second");
      return;
    }
    if (request.url === "/large-stream") {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      const chunk = Buffer.alloc(64 * 1024, 7);
      for (let index = 0; index < 128; index += 1) {
        if (!response.write(chunk)) await once(response, "drain");
      }
      response.end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    response.writeHead(207, {
      "content-type": "application/json",
      "x-upstream": "echo",
      connection: "x-remove-response",
      "x-remove-response": "hidden",
    });
    response.end(
      JSON.stringify({
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }),
    );
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const upstreamAddress = upstream.address();
  assert.ok(typeof upstreamAddress === "object" && upstreamAddress !== null);
  upstreamOrigin = `https://127.0.0.1:${upstreamAddress.port}`;

  const directory = await mkdtemp(join(tmpdir(), "proxify-integration-"));
  store = new Store(join(directory, "db.sqlite"), randomBytes(32));
  for (const id of ["none", "bearer", "basic", "header", "query"]) {
    store.addSystem({
      id,
      origin: upstreamOrigin,
      enabled: true,
      allowedHeaders: id === "none" ? ["x-custom"] : [],
    });
  }
  store.setCredential("bearer", { type: "bearer", token: "bearer-value" });
  store.setCredential("basic", { type: "basic", username: "basic-user", password: "basic-pass" });
  store.setCredential("header", { type: "api-key-header", name: "x-api-key", value: "header-value" });
  store.setCredential("query", { type: "api-key-query", name: "api_key", value: "query value" });
  proxy = createProxifyServer({ config: config(), store, upstreamCa: certificate });
  proxyPort = await listenProxy(proxy);
});

after(async () => {
  await proxy.close();
  store.close();
  await new Promise<void>((resolve, reject) =>
    upstream.close((error) => (error === undefined ? resolve() : reject(error))),
  );
});

test("health endpoints distinguish liveness and readiness", async () => {
  assert.equal((await request(proxyPort, "/livez")).status, 200);
  assert.equal((await request(proxyPort, "/readyz")).status, 200);
  assert.equal((await request(proxyPort, "/livez", { method: "POST" })).status, 405);
});

test("preserves ordinary methods, path, query, JSON bodies, status, and headers", async () => {
  for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
    const body = method === "GET" || method === "OPTIONS" ? undefined : JSON.stringify({ method });
    const response = await request(proxyPort, "/v1/proxy/none/items/%E2%9C%93?x=%2F&x=2", {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      ...(body === undefined ? {} : { body }),
    });
    assert.equal(response.status, 207, method);
    assert.equal(response.headers["x-upstream"], "echo");
    assert.equal(response.headers["x-remove-response"], undefined);
    const echo = JSON.parse(response.body.toString("utf8")) as Record<string, unknown>;
    assert.equal(echo.method, method);
    assert.equal(echo.url, "/items/%E2%9C%93?x=%2F&x=2");
    assert.equal(echo.body, body ?? "");
  }
});

test("injects every credential mode and strips caller-sensitive headers", async () => {
  const bearer = JSON.parse((await request(proxyPort, "/v1/proxy/bearer/echo")).body.toString()) as {
    headers: Record<string, string>;
  };
  assert.equal(bearer.headers.authorization, "Bearer bearer-value");

  const basic = JSON.parse((await request(proxyPort, "/v1/proxy/basic/echo")).body.toString()) as {
    headers: Record<string, string>;
  };
  assert.equal(
    basic.headers.authorization,
    `Basic ${Buffer.from("basic-user:basic-pass").toString("base64")}`,
  );

  const header = JSON.parse((await request(proxyPort, "/v1/proxy/header/echo")).body.toString()) as {
    headers: Record<string, string>;
  };
  assert.equal(header.headers["x-api-key"], "header-value");

  const query = JSON.parse((await request(proxyPort, "/v1/proxy/query/echo?a=%2F")).body.toString()) as {
    url: string;
  };
  assert.equal(query.url, "/echo?a=%2F&api_key=query%20value");

  const none = JSON.parse(
    (
      await request(proxyPort, "/v1/proxy/none/echo", {
        headers: {
          authorization: "caller-secret",
          cookie: "session=caller-secret",
          "x-forwarded-for": "192.0.2.1",
          "x-custom": "custom-value",
          "x-ignored": "ignored-value",
        },
      })
    ).body.toString(),
  ) as { headers: Record<string, string> };
  assert.equal(none.headers.authorization, undefined);
  assert.equal(none.headers.cookie, undefined);
  assert.equal(none.headers["x-forwarded-for"], undefined);
  assert.equal(none.headers["x-custom"], "custom-value");
  assert.equal(none.headers["x-ignored"], undefined);
  assert.equal(none.headers["user-agent"], "proxify/1.0");
});

test("rejects credential overrides and non-JSON bodies before reaching upstream", async () => {
  const beforeHits = hits;
  assert.equal(
    (
      await request(proxyPort, "/v1/proxy/header/echo", {
        headers: { "x-api-key": "caller-value" },
      })
    ).status,
    400,
  );
  assert.equal((await request(proxyPort, "/v1/proxy/query/echo?api_key=a&api_key=b")).status, 400);
  assert.equal(
    (
      await request(proxyPort, "/v1/proxy/none/echo", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "not-json-media",
      })
    ).status,
    415,
  );
  assert.equal(hits, beforeHits);
});

test("passes redirects and non-JSON upstream errors through without interpretation", async () => {
  const redirect = await request(proxyPort, "/v1/proxy/none/redirect");
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.location, "/final");
  assert.equal(redirect.body.toString(), "redirect-body");
  const error = await request(proxyPort, "/v1/proxy/none/nonjson-error");
  assert.equal(error.status, 418);
  assert.equal(error.headers["content-type"], "text/plain");
  assert.equal(error.body.toString(), "plain teapot");
});

test("preserves an explicitly empty query marker", async () => {
  const response = await request(proxyPort, "/v1/proxy/none/echo?");
  const echo = JSON.parse(response.body.toString()) as { url: string };
  assert.equal(echo.url, "/echo?");
});

test("streams the response before completion and transfers a large response", async () => {
  const firstChunkAt = await new Promise<number>((resolve, reject) => {
    const started = Date.now();
    const outgoing = httpRequest(
      { host: "127.0.0.1", port: proxyPort, path: "/v1/proxy/none/stream-timing" },
      (response) => {
        response.once("data", () => resolve(Date.now() - started));
        response.resume();
      },
    );
    outgoing.once("error", reject);
    outgoing.end();
  });
  assert.ok(firstChunkAt < 70, `first chunk arrived after ${firstChunkAt}ms`);
  const large = await request(proxyPort, "/v1/proxy/none/large-stream");
  assert.equal(large.body.length, 8 * 1024 * 1024);
  assert.equal(large.body[0], 7);
  assert.equal(large.body.at(-1), 7);
});

test("returns 503 immediately when the configured in-flight limit is saturated", async () => {
  const limited = createProxifyServer({
    config: config({ maxInFlight: 1 }),
    store,
    upstreamCa: certificate,
  });
  const port = await listenProxy(limited);
  const held = request(port, "/v1/proxy/none/hold");
  await holdStarted;
  const saturated = await request(port, "/v1/proxy/none/echo");
  assert.equal(saturated.status, 503);
  releaseHold?.();
  assert.equal((await held).status, 200);
  await limited.close();
});

test("maps response-header timeouts and invalid TLS to gateway errors", async () => {
  const timed = createProxifyServer({
    config: config({ headersTimeoutMs: 100 }),
    store,
    upstreamCa: certificate,
  });
  const timedPort = await listenProxy(timed);
  try {
    assert.equal((await request(timedPort, "/v1/proxy/none/slow-headers")).status, 504);
  } finally {
    await timed.close();
  }

  const untrusted = createProxifyServer({ config: config(), store });
  const untrustedPort = await listenProxy(untrusted);
  try {
    assert.equal((await request(untrustedPort, "/v1/proxy/none/echo")).status, 502);
  } finally {
    await untrusted.close();
  }
});

test("configuration and credential replacement is atomic during traffic", async () => {
  store.setCredential("bearer", { type: "bearer", token: "old-value" });
  const requests = Array.from({ length: 20 }, () => request(proxyPort, "/v1/proxy/bearer/echo"));
  store.setCredential("bearer", { type: "bearer", token: "new-value" });
  const responses = await Promise.all(requests);
  const values = responses.map((response) => {
    const echo = JSON.parse(response.body.toString()) as { headers: Record<string, string> };
    return echo.headers.authorization;
  });
  assert.ok(values.every((value) => value === "Bearer old-value" || value === "Bearer new-value"));
  assert.ok(values.every((value) => value !== undefined));
});

test("rejects disabled and unknown systems, CONNECT, TRACE, upgrades, and ambiguous targets", async () => {
  store.setEnabled("none", false);
  assert.equal((await request(proxyPort, "/v1/proxy/none/echo")).status, 404);
  store.setEnabled("none", true);
  assert.equal((await request(proxyPort, "/v1/proxy/missing/echo")).status, 404);
  assert.equal((await request(proxyPort, "/v1/proxy/none/echo", { method: "TRACE" })).status, 405);
  assert.match(
    await rawRequest(
      proxyPort,
      `CONNECT example.com:443 HTTP/1.1\r\nHost: 127.0.0.1:${proxyPort}\r\n\r\n`,
    ),
    /^HTTP\/1\.1 405 Method Not Allowed/,
  );
  assert.equal(
    (await request(proxyPort, "https://evil.example/v1/proxy/none/echo")).status,
    400,
  );
  assert.equal((await request(proxyPort, "/v1/proxy/none//evil.example/a")).status, 400);
  assert.equal(
    (
      await request(proxyPort, "/v1/proxy/none/echo", {
        headers: { connection: "upgrade", upgrade: "websocket" },
      })
    ).status,
    400,
  );
});
