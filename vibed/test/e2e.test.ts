import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const testDirectory = dirname(fileURLToPath(import.meta.url));
const cliPath = join(testDirectory, "..", "dist", "cli.js");
const daemonPath = join(testDirectory, "..", "dist", "daemon.js");
const certificatePath = join(testDirectory, "fixtures", "cert.pem");
const privateKeyPath = join(testDirectory, "fixtures", "key.pem");
const certificate = readFileSync(certificatePath, "utf8");
const privateKey = readFileSync(privateKeyPath, "utf8");

interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

interface RunningDaemon {
  child: ChildProcessWithoutNullStreams;
  port: number;
  stdout(): string;
  stderr(): string;
}

interface Response {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

function environment(
  databasePath: string,
  masterKey: string,
  overrides: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PROXIFY_DB_PATH: databasePath,
    PROXIFY_MASTER_KEY: masterKey,
    ...overrides,
  };
}

function runProcess(
  entrypoint: string,
  args: string[],
  processEnvironment: NodeJS.ProcessEnv,
  input = "",
): Promise<ProcessResult> {
  const child = spawn(process.execPath, [entrypoint, ...args], {
    env: processEnvironment,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdin.end(input);
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

async function runCli(
  args: string[],
  processEnvironment: NodeJS.ProcessEnv,
  input = "",
): Promise<ProcessResult> {
  return runProcess(cliPath, args, processEnvironment, input);
}

function assertSucceeded(result: ProcessResult): void {
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.code, 0, result.stderr);
}

async function startDaemon(processEnvironment: NodeJS.ProcessEnv): Promise<RunningDaemon> {
  const child = spawn(process.execPath, [daemonPath], {
    env: processEnvironment,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.end();
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });

  const port = await new Promise<number>((resolve, reject) => {
    let started = false;
    const timer = setTimeout(() => {
      if (started) return;
      child.kill("SIGKILL");
      reject(new Error(`daemon did not start; stderr: ${stderr}`));
    }, 5_000);
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      if (started) return;
      const match = /proxify listening on 127\.0\.0\.1:(\d+)/.exec(stderr);
      if (match === null) return;
      started = true;
      clearTimeout(timer);
      resolve(Number(match[1]!));
    });
    child.once("error", (error) => {
      if (started) return;
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      if (started) return;
      clearTimeout(timer);
      reject(new Error(`daemon exited before listening (${String(code)}, ${String(signal)}): ${stderr}`));
    });
  });

  return {
    child,
    port,
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

function stopDaemon(daemon: RunningDaemon): Promise<ProcessResult> {
  const { child } = daemon;
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({
      code: child.exitCode,
      signal: child.signalCode,
      stdout: daemon.stdout(),
      stderr: daemon.stderr(),
    });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`daemon did not stop; stderr: ${daemon.stderr()}`));
    }, 5_000);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout: daemon.stdout(), stderr: daemon.stderr() });
    });
    child.kill("SIGTERM");
  });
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
        response.once("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    outgoing.once("error", reject);
    outgoing.end(body);
  });
}

async function listen(server: HttpsServer): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      const address = server.address();
      assert.ok(typeof address === "object" && address !== null);
      resolve(address.port);
    });
  });
}

async function close(server: HttpsServer): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error === undefined ? resolve() : reject(error)));
  });
}

test("the built CLI provisions and hot-updates the built daemon", { timeout: 20_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "proxify-e2e-"));
  const databasePath = join(directory, "proxify.sqlite");
  const masterKey = randomBytes(32).toString("base64");
  let daemon: RunningDaemon | undefined;
  const upstream = createHttpsServer({ cert: certificate, key: privateKey }, async (incoming, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    response.writeHead(201, { "content-type": "application/json", "x-upstream": "e2e" });
    response.end(
      JSON.stringify({
        method: incoming.method,
        url: incoming.url,
        headers: incoming.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }),
    );
  });

  try {
    const upstreamPort = await listen(upstream);
    const processEnvironment = environment(databasePath, masterKey);
    const added = await runCli(
      [
        "system",
        "add",
        "billing",
        `https://127.0.0.1:${upstreamPort}`,
        "--allow-header",
        "X-Tenant-ID",
      ],
      processEnvironment,
    );
    assertSucceeded(added);
    assert.deepEqual(JSON.parse(added.stdout), { systemId: "billing", created: true });

    const firstSecret = `first-${randomBytes(12).toString("hex")}`;
    const configured = await runCli(
      ["credential", "set", "billing", "bearer"],
      processEnvironment,
      JSON.stringify({ token: firstSecret }),
    );
    assertSucceeded(configured);
    assert.equal(`${configured.stdout}${configured.stderr}`.includes(firstSecret), false);
    assert.deepEqual(JSON.parse(configured.stdout), {
      systemId: "billing",
      configured: true,
      type: "bearer",
      injectionName: "authorization",
    });

    daemon = await startDaemon(
      environment(databasePath, masterKey, {
        NODE_EXTRA_CA_CERTS: certificatePath,
        PROXIFY_PORT: "0",
      }),
    );
    assert.equal((await request(daemon.port, "/livez")).status, 200);
    assert.equal((await request(daemon.port, "/readyz")).status, 200);

    const body = JSON.stringify({ amount: 7 });
    const proxied = await request(daemon.port, "/v1/proxy/billing/v2/invoices?dry_run=true", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tenant-id": "tenant-42",
      },
      body,
    });
    assert.equal(proxied.status, 201);
    assert.equal(proxied.headers["x-upstream"], "e2e");
    const echoed = JSON.parse(proxied.body.toString("utf8")) as {
      method: string;
      url: string;
      headers: Record<string, string>;
      body: string;
    };
    assert.equal(echoed.method, "POST");
    assert.equal(echoed.url, "/v2/invoices?dry_run=true");
    assert.equal(echoed.headers.authorization, `Bearer ${firstSecret}`);
    assert.equal(echoed.headers["x-tenant-id"], "tenant-42");
    assert.equal(echoed.body, body);

    const secondSecret = `second-${randomBytes(12).toString("hex")}`;
    const rotated = await runCli(
      ["credential", "set", "billing", "bearer"],
      processEnvironment,
      JSON.stringify({ token: secondSecret }),
    );
    assertSucceeded(rotated);
    assert.equal(`${rotated.stdout}${rotated.stderr}`.includes(secondSecret), false);
    const afterRotation = await request(daemon.port, "/v1/proxy/billing/current");
    const rotatedEcho = JSON.parse(afterRotation.body.toString("utf8")) as {
      headers: Record<string, string>;
    };
    assert.equal(rotatedEcho.headers.authorization, `Bearer ${secondSecret}`);

    const disabled = await runCli(["system", "disable", "billing"], processEnvironment);
    assertSucceeded(disabled);
    assert.equal((await request(daemon.port, "/v1/proxy/billing/current")).status, 404);
    const enabled = await runCli(["system", "enable", "billing"], processEnvironment);
    assertSucceeded(enabled);
    assert.equal((await request(daemon.port, "/v1/proxy/billing/current")).status, 201);

    const stopped = await stopDaemon(daemon);
    daemon = undefined;
    assertSucceeded(stopped);
    assert.equal(stopped.stdout, "");
    assert.equal(stopped.stderr.includes(firstSecret), false);
    assert.equal(stopped.stderr.includes(secondSecret), false);
  } finally {
    if (daemon !== undefined) await stopDaemon(daemon).catch(() => undefined);
    await close(upstream).catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
});

test("a daemon with the wrong key stays live but never becomes ready", { timeout: 15_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "proxify-e2e-wrong-key-"));
  const databasePath = join(directory, "proxify.sqlite");
  const masterKey = randomBytes(32).toString("base64");
  let daemon: RunningDaemon | undefined;
  try {
    const added = await runCli(
      ["system", "add", "orders", "https://example.com"],
      environment(databasePath, masterKey),
    );
    assertSucceeded(added);

    const wrongKey = randomBytes(32).toString("base64");
    daemon = await startDaemon(environment(databasePath, wrongKey, { PROXIFY_PORT: "0" }));
    assert.deepEqual(JSON.parse((await request(daemon.port, "/livez")).body.toString("utf8")), {
      status: "live",
    });
    const readiness = await request(daemon.port, "/readyz");
    assert.equal(readiness.status, 503);
    assert.deepEqual(JSON.parse(readiness.body.toString("utf8")), { status: "not_ready" });
    const proxied = await request(daemon.port, "/v1/proxy/orders/resource");
    assert.equal(proxied.status, 503);
    assert.deepEqual(JSON.parse(proxied.body.toString("utf8")), {
      error: "database_not_ready",
    });

    const stopped = await stopDaemon(daemon);
    daemon = undefined;
    assertSucceeded(stopped);
    assert.equal(stopped.stderr.includes(wrongKey), false);
  } finally {
    if (daemon !== undefined) await stopDaemon(daemon).catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
});
