import {
  createServer,
  type IncomingMessage,
  type OutgoingHttpHeader,
  type Server,
  type ServerResponse,
} from "node:http";
import { pipeline } from "node:stream/promises";

import type { Dispatcher } from "undici";

import type { RuntimeConfig } from "./config.ts";
import { ProxifyError } from "./errors.ts";
import { PoolManager } from "./pools.ts";
import {
  assertCredentialNotSupplied,
  forwardedRequestHeaders,
  injectCredential,
  parseProxyTarget,
  validateRequestBodyMediaType,
} from "./request-policy.ts";
import type { Store } from "./store.ts";
import {
  connectionHeaderTokens,
  isBlockedResponseHeader,
} from "./validation.ts";

export interface ProxyServerOptions {
  config: RuntimeConfig;
  store?: Store;
  upstreamCa?: string;
}

export interface ProxifyServer {
  server: Server;
  pools: PoolManager;
  close(): Promise<void>;
}

function sendJson(response: ServerResponse, status: number, code: string): void {
  if (response.headersSent || response.destroyed) return;
  const body = Buffer.from(JSON.stringify({ error: code }));
  response.writeHead(status, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
  });
  response.end(body);
}

function sendHealth(response: ServerResponse, status: number, state: string): void {
  if (response.headersSent || response.destroyed) return;
  const body = Buffer.from(JSON.stringify({ status: state }));
  response.writeHead(status, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
  });
  response.end(body);
}

function statusForPolicyError(error: ProxifyError): number {
  switch (error.code) {
    case "UNKNOWN_ENDPOINT":
    case "UNKNOWN_SYSTEM":
      return 404;
    case "UNSUPPORTED_MEDIA_TYPE":
      return 415;
    case "DATABASE_NOT_READY":
    case "AUTHENTICATION_FAILED":
    case "CORRUPT_DATABASE":
    case "INVALID_ENCRYPTED_CREDENTIAL":
      return 503;
    default:
      return 400;
  }
}

function setUpstreamHeaders(
  response: ServerResponse,
  headers: Record<string, string | string[] | undefined>,
): void {
  const connectionValue = headers.connection;
  const tokens = connectionHeaderTokens(
    Array.isArray(connectionValue) ? connectionValue.join(",") : connectionValue,
  );
  for (const [rawName, value] of Object.entries(headers)) {
    const name = rawName.toLowerCase();
    if (value === undefined || isBlockedResponseHeader(name, tokens)) continue;
    response.setHeader(name, value as OutgoingHttpHeader);
  }
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { code?: string }).code;
  return (
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    code === "UND_ERR_HEADERS_TIMEOUT" ||
    code === "UND_ERR_BODY_TIMEOUT" ||
    code === "UND_ERR_ABORTED"
  );
}

export function createProxifyServer(options: ProxyServerOptions): ProxifyServer {
  const { config, store } = options;
  const pools = new PoolManager(config, store, options.upstreamCa);
  let inFlight = 0;

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    response.once("finish", () => {
      if (!request.complete && !request.destroyed) request.resume();
    });
    const target = request.url ?? "";
    if (target === "/livez") {
      if (request.method !== "GET") return sendJson(response, 405, "method_not_allowed");
      return sendHealth(response, 200, "live");
    }
    if (target === "/readyz") {
      if (request.method !== "GET") return sendJson(response, 405, "method_not_allowed");
      const ready = store?.readiness().ready === true;
      return sendHealth(response, ready ? 200 : 503, ready ? "ready" : "not_ready");
    }
    if (request.method === "CONNECT" || request.method === "TRACE") {
      return sendJson(response, 405, "method_not_allowed");
    }
    const connectionTokens = connectionHeaderTokens(request.headers.connection);
    if (request.headers.upgrade !== undefined || connectionTokens.has("upgrade")) {
      return sendJson(response, 400, "protocol_upgrade_forbidden");
    }
    let parsed;
    try {
      parsed = parseProxyTarget(target);
    } catch (error) {
      if (error instanceof ProxifyError) {
        return sendJson(response, statusForPolicyError(error), error.code.toLowerCase());
      }
      return sendJson(response, 400, "malformed_path");
    }
    if (inFlight >= config.maxInFlight) {
      return sendJson(response, 503, "saturated");
    }
    if (store === undefined) return sendJson(response, 503, "not_ready");

    inFlight += 1;
    const abortController = new AbortController();
    let inactivity = false;
    let clientAborted = false;
    request.once("aborted", () => {
      clientAborted = true;
      abortController.abort();
    });
    response.once("close", () => {
      if (!response.writableEnded) {
        clientAborted = true;
        abortController.abort();
      }
    });
    request.setTimeout(config.bodyTimeoutMs, () => {
      inactivity = true;
      abortController.abort();
    });

    try {
      const system = store.getSystem(parsed.systemId);
      if (system === undefined || !system.enabled) {
        sendJson(response, 404, "unknown_system");
        return;
      }
      const hasBody = validateRequestBodyMediaType(request);
      assertCredentialNotSupplied(request, parsed.rawQuery, system.credential);
      const headers = forwardedRequestHeaders(request, system);
      const outbound = injectCredential(
        headers,
        parsed.upstreamPath,
        parsed.rawQuery,
        system.credential,
        parsed.hasQuery,
      );
      const requestOptions: Dispatcher.RequestOptions = {
        method: (request.method ?? "GET") as Dispatcher.HttpMethod,
        path: outbound.path,
        headers: outbound.headers,
        signal: abortController.signal,
        idempotent: false,
        headersTimeout: config.headersTimeoutMs,
        bodyTimeout: config.bodyTimeoutMs,
        ...(hasBody ? { body: request } : {}),
      };
      const upstream = await pools.get(system.origin).request(requestOptions);
      response.statusCode = upstream.statusCode;
      setUpstreamHeaders(response, upstream.headers);
      await pipeline(upstream.body, response, { signal: abortController.signal });
    } catch (error) {
      if (clientAborted) return;
      if (error instanceof ProxifyError) {
        sendJson(response, statusForPolicyError(error), error.code.toLowerCase());
      } else if (inactivity || isTimeoutError(error)) {
        sendJson(response, request.complete ? 504 : 408, "upstream_timeout");
      } else {
        sendJson(response, 502, "upstream_failure");
      }
    } finally {
      try {
        request.setTimeout(0);
      } catch {
        // The socket may already be detached after a client or TLS failure.
      }
      inFlight -= 1;
    }
  };

  const server = createServer((request, response) => void handle(request, response));
  server.requestTimeout = 0;
  server.timeout = 0;
  server.on("upgrade", (_request, socket) => {
    socket.end(
      "HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
    );
  });
  server.on("connect", (_request, socket) => {
    socket.end(
      "HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
    );
  });
  server.on("clientError", (_error, socket) => {
    if (!socket.writable) return;
    socket.end(
      "HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
    );
  });

  return {
    server,
    pools,
    async close(): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
        server.closeIdleConnections();
      });
      await pools.close();
    },
  };
}
