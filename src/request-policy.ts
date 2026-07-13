import type { IncomingMessage } from "node:http";

import { ProxifyError } from "./errors.ts";
import type { Credential, RuntimeSystem } from "./types.ts";
import {
  SAFE_REQUEST_HEADERS,
  connectionHeaderTokens,
  isBlockedRequestHeader,
  isJsonMediaType,
} from "./validation.ts";

export const PROXIFY_USER_AGENT = "proxify/1.0";

export type ProxyHeaders = Record<string, string | string[]>;

export interface ParsedProxyTarget {
  systemId: string;
  upstreamPath: string;
  rawQuery: string;
  hasQuery: boolean;
}

function hasMalformedPercentEncoding(value: string): boolean {
  for (let index = value.indexOf("%"); index !== -1; index = value.indexOf("%", index + 1)) {
    if (!/^[0-9A-Fa-f]{2}$/.test(value.slice(index + 1, index + 3))) return true;
  }
  return false;
}

export function parseProxyTarget(target: string): ParsedProxyTarget {
  if (
    target === "" ||
    !target.startsWith("/") ||
    target.startsWith("//") ||
    target.includes("#") ||
    target.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(target) ||
    hasMalformedPercentEncoding(target)
  ) {
    throw new ProxifyError("Malformed request target", "MALFORMED_PATH");
  }
  const queryIndex = target.indexOf("?");
  const rawPath = queryIndex === -1 ? target : target.slice(0, queryIndex);
  const rawQuery = queryIndex === -1 ? "" : target.slice(queryIndex + 1);
  const prefix = "/v1/proxy/";
  if (!rawPath.startsWith(prefix)) {
    throw new ProxifyError("Unknown endpoint", "UNKNOWN_ENDPOINT");
  }
  const remainder = rawPath.slice(prefix.length);
  const pathSeparator = remainder.indexOf("/");
  if (pathSeparator <= 0) {
    throw new ProxifyError("Proxy path must include a system ID and path", "MALFORMED_PATH");
  }
  const rawSystemId = remainder.slice(0, pathSeparator);
  let systemId: string;
  try {
    systemId = decodeURIComponent(rawSystemId);
  } catch {
    throw new ProxifyError("Malformed system ID", "MALFORMED_PATH");
  }
  if (systemId !== rawSystemId) {
    throw new ProxifyError("System ID must not be percent encoded", "MALFORMED_PATH");
  }
  const upstreamPath = remainder.slice(pathSeparator);
  if (upstreamPath.startsWith("//")) {
    throw new ProxifyError("Authority-like upstream paths are forbidden", "MALFORMED_PATH");
  }
  for (const rawSegment of upstreamPath.split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      throw new ProxifyError("Malformed upstream path", "MALFORMED_PATH");
    }
    if (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      /[\u0000-\u001f\u007f]/.test(decoded)
    ) {
      throw new ProxifyError("Ambiguous upstream path is forbidden", "MALFORMED_PATH");
    }
  }
  return { systemId, upstreamPath, rawQuery, hasQuery: queryIndex !== -1 };
}

export function requestMayHaveBody(request: IncomingMessage): boolean {
  const contentLength = request.headers["content-length"];
  if (contentLength !== undefined) {
    if (Array.isArray(contentLength) || !/^[0-9]+$/.test(contentLength)) {
      throw new ProxifyError("Invalid Content-Length", "INVALID_BODY_METADATA");
    }
    return BigInt(contentLength) > 0n;
  }
  return request.headers["transfer-encoding"] !== undefined;
}

export function validateRequestBodyMediaType(request: IncomingMessage): boolean {
  const hasBody = requestMayHaveBody(request);
  if (hasBody && !isJsonMediaType(request.headers["content-type"])) {
    throw new ProxifyError(
      "Non-empty request bodies require an application/json or application/*+json Content-Type",
      "UNSUPPORTED_MEDIA_TYPE",
    );
  }
  return hasBody;
}

export function assertCredentialNotSupplied(
  request: IncomingMessage,
  rawQuery: string,
  credential: Credential | null,
): void {
  if (credential === null) return;
  switch (credential.type) {
    case "bearer":
    case "basic":
      if (request.headers.authorization !== undefined) {
        throw new ProxifyError(
          "Caller must not supply a credential-controlled header",
          "CREDENTIAL_OVERRIDE",
        );
      }
      return;
    case "api-key-header":
      if (request.headers[credential.name] !== undefined) {
        throw new ProxifyError(
          "Caller must not supply a credential-controlled header",
          "CREDENTIAL_OVERRIDE",
        );
      }
      return;
    case "api-key-query":
      if (queryContainsParameter(rawQuery, credential.name)) {
        throw new ProxifyError(
          "Caller must not supply a credential-controlled query parameter",
          "CREDENTIAL_OVERRIDE",
        );
      }
  }
}

function queryContainsParameter(rawQuery: string, name: string): boolean {
  for (const component of rawQuery.split(/[&;]/)) {
    const separator = component.indexOf("=");
    const rawName = separator === -1 ? component : component.slice(0, separator);
    try {
      if (decodeURIComponent(rawName.replace(/\+/g, " ")) === name) return true;
    } catch {
      return true;
    }
  }
  return false;
}

export function forwardedRequestHeaders(
  request: IncomingMessage,
  system: RuntimeSystem,
): ProxyHeaders {
  const connectionTokens = connectionHeaderTokens(request.headers.connection);
  const custom = new Set(system.allowedHeaders);
  const headers: ProxyHeaders = {};
  for (const [rawName, value] of Object.entries(request.headers)) {
    const name = rawName.toLowerCase();
    if (
      value === undefined ||
      isBlockedRequestHeader(name, connectionTokens) ||
      (!SAFE_REQUEST_HEADERS.has(name) && !custom.has(name))
    ) {
      continue;
    }
    headers[name] = value;
  }
  headers["user-agent"] = PROXIFY_USER_AGENT;
  return headers;
}

export function injectCredential(
  headers: ProxyHeaders,
  upstreamPath: string,
  rawQuery: string,
  credential: Credential | null,
  hasQuery = false,
): { headers: ProxyHeaders; path: string } {
  let query = rawQuery;
  if (credential !== null) {
    switch (credential.type) {
      case "bearer":
        headers.authorization = `Bearer ${credential.token}`;
        break;
      case "basic": {
        const bytes = Buffer.from(`${credential.username}:${credential.password}`, "utf8");
        try {
          headers.authorization = `Basic ${bytes.toString("base64")}`;
        } finally {
          bytes.fill(0);
        }
        break;
      }
      case "api-key-header":
        headers[credential.name] = credential.value;
        break;
      case "api-key-query": {
        const injected = `${encodeURIComponent(credential.name)}=${encodeURIComponent(credential.value)}`;
        query = query === "" ? injected : `${query}&${injected}`;
        break;
      }
    }
  }
  return {
    headers,
    path: query === "" ? `${upstreamPath}${hasQuery ? "?" : ""}` : `${upstreamPath}?${query}`,
  };
}
