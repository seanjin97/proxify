import { validateHeaderName, validateHeaderValue } from "node:http";

import { ProxifyError } from "./errors.ts";

const SYSTEM_ID = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;
const QUERY_NAME = /^[A-Za-z0-9._~-]{1,128}$/;

export const FIXED_BLOCKED_REQUEST_HEADERS = new Set([
  "authorization",
  "connection",
  "cookie",
  "cookie2",
  "forwarded",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "via",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-port",
  "x-forwarded-proto",
  "x-forwarded-server",
  "x-real-ip",
]);

export const SAFE_REQUEST_HEADERS = new Set([
  "accept",
  "accept-charset",
  "accept-encoding",
  "accept-language",
  "cache-control",
  "content-encoding",
  "content-language",
  "content-length",
  "content-location",
  "content-md5",
  "content-range",
  "content-type",
  "digest",
  "expires",
  "if-match",
  "if-modified-since",
  "if-none-match",
  "if-range",
  "if-unmodified-since",
  "idempotency-key",
  "last-modified",
  "pragma",
  "prefer",
  "preference-applied",
  "range",
  "want-digest",
]);

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export function validateSystemId(id: string): string {
  if (!SYSTEM_ID.test(id)) {
    throw new ProxifyError(
      "System ID must be 1-64 lowercase letters, digits, dots, underscores, or hyphens and must start and end with a letter or digit",
      "INVALID_SYSTEM_ID",
    );
  }
  return id;
}

export function normalizeOrigin(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new ProxifyError("Origin must be a valid HTTPS origin", "INVALID_ORIGIN");
  }
  const schemeMatch = /^https:\/\//i.exec(input);
  const authorityStart = schemeMatch?.[0].length ?? -1;
  const rawSuffixStart =
    authorityStart === -1
      ? -1
      : input.slice(authorityStart).search(/[\\/?#]/);
  const rawSuffix =
    rawSuffixStart === -1
      ? ""
      : input.slice(authorityStart + rawSuffixStart);
  if (
    input !== input.trim() ||
    authorityStart === -1 ||
    (rawSuffix !== "" && rawSuffix !== "/") ||
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new ProxifyError(
      "Origin must use HTTPS and contain no user info, path, query, or fragment",
      "INVALID_ORIGIN",
    );
  }
  return url.origin;
}

export function normalizeAllowedHeaders(headers: readonly string[]): string[] {
  const normalized = new Set<string>();
  for (const header of headers) {
    try {
      validateHeaderName(header);
    } catch {
      throw new ProxifyError(`Invalid request header name: ${header}`, "INVALID_HEADER");
    }
    const name = header.toLowerCase();
    if (
      FIXED_BLOCKED_REQUEST_HEADERS.has(name) ||
      name.startsWith("proxy-") ||
      name.startsWith("x-forwarded-") ||
      name.startsWith(":")
    ) {
      throw new ProxifyError(
        `Header cannot be allowed: ${header}`,
        "FORBIDDEN_HEADER",
      );
    }
    normalized.add(name);
  }
  return [...normalized].sort();
}

export function validateQueryCredentialName(name: string): string {
  if (!QUERY_NAME.test(name)) {
    throw new ProxifyError(
      "API-key query name must be 1-128 URL-safe characters",
      "INVALID_QUERY_NAME",
    );
  }
  return name;
}

export function validateCredentialHeaderName(name: string): string {
  let normalized: string[];
  try {
    normalized = normalizeAllowedHeaders([name]);
  } catch (error) {
    if (error instanceof ProxifyError) {
      throw new ProxifyError(
        "Invalid or forbidden API-key header name",
        "INVALID_CREDENTIAL_HEADER",
      );
    }
    throw error;
  }
  return normalized[0]!;
}

export function validateOutboundHeaderValue(name: string, value: string): void {
  try {
    validateHeaderValue(name, value);
  } catch {
    throw new ProxifyError(
      "Credential contains characters that cannot be used in an HTTP header",
      "INVALID_CREDENTIAL",
    );
  }
}

export function isJsonMediaType(contentType: string | undefined): boolean {
  if (contentType === undefined) return false;
  if (contentType.includes(",")) return false;
  const [rawMediaType, ...parameters] = contentType.split(";");
  const mediaType = rawMediaType?.trim().toLowerCase() ?? "";
  if (!/^application\/[a-z0-9!#$&^_.+-]+$/.test(mediaType)) return false;
  const subtype = mediaType.slice("application/".length);
  if (subtype !== "json" && !subtype.endsWith("+json")) return false;
  return parameters.every((parameter) => {
    const separator = parameter.indexOf("=");
    if (separator <= 0) return false;
    const name = parameter.slice(0, separator).trim();
    const value = parameter.slice(separator + 1).trim();
    return /^[a-z0-9!#$%&'*+.^_`|~-]+$/i.test(name) && value !== "";
  });
}

export function connectionHeaderTokens(value: string | undefined): Set<string> {
  const result = new Set<string>();
  if (value === undefined) return result;
  for (const part of value.split(",")) {
    const token = part.trim().toLowerCase();
    if (token !== "") result.add(token);
  }
  return result;
}

export function isBlockedRequestHeader(
  name: string,
  connectionTokens: ReadonlySet<string>,
): boolean {
  return (
    FIXED_BLOCKED_REQUEST_HEADERS.has(name) ||
    connectionTokens.has(name) ||
    name.startsWith("proxy-") ||
    name.startsWith("x-forwarded-") ||
    name.startsWith(":")
  );
}

export function isBlockedResponseHeader(
  name: string,
  connectionTokens: ReadonlySet<string>,
): boolean {
  return HOP_BY_HOP_RESPONSE_HEADERS.has(name) || connectionTokens.has(name);
}
