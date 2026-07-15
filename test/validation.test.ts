import assert from "node:assert/strict";
import { test } from "node:test";

import { parseCredentialInput, parseCredentialStdin } from "../src/credentials.ts";
import {
  assertCredentialNotSupplied,
  forwardedRequestHeaders,
  injectCredential,
  parseProxyTarget,
} from "../src/request-policy.ts";
import type { RuntimeSystem } from "../src/types.ts";
import {
  isJsonMediaType,
  normalizeAllowedHeaders,
  normalizeOrigin,
  validateSystemId,
} from "../src/validation.ts";

test("normalizes exact HTTPS origins and rejects expanded origins", () => {
  assert.equal(normalizeOrigin("https://EXAMPLE.com:443"), "https://example.com");
  for (const invalid of [
    "http://example.com",
    "https://user@example.com",
    "https://example.com/path",
    "https://example.com/%2e",
    "https:example.com",
    " https://example.com",
    "https://example.com/?x=1",
    "https://example.com/#fragment",
  ]) {
    assert.throws(() => normalizeOrigin(invalid));
  }
});

test("validates system IDs and additional header names", () => {
  assert.equal(validateSystemId("orders.v1"), "orders.v1");
  assert.deepEqual(normalizeAllowedHeaders(["X-Vendor-ID", "x-vendor-id"]), [
    "x-vendor-id",
  ]);
  for (const id of ["UPPER", "-bad", "bad-", "", "a".repeat(65)]) {
    assert.throws(() => validateSystemId(id));
  }
  for (const header of ["Host", "Authorization", "Cookie", "X-Forwarded-For", "bad header"]) {
    assert.throws(() => normalizeAllowedHeaders([header]));
  }
});

test("accepts JSON media types only", () => {
  for (const value of [
    "application/json",
    "Application/JSON; Charset=utf-8",
    "application/problem+json",
    "application/vnd.example.v2+json; charset=utf-8",
  ]) {
    assert.equal(isJsonMediaType(value), true, value);
  }
  for (const value of [undefined, "text/json", "application/xml", "application/json,"]) {
    assert.equal(isJsonMediaType(value), false, value);
  }
});

test("parses and preserves safe paths and raw queries", () => {
  assert.deepEqual(parseProxyTarget("/v1/proxy/orders/a%20b/items?x=%2F&x=2"), {
    systemId: "orders",
    upstreamPath: "/a%20b/items",
    rawQuery: "x=%2F&x=2",
    hasQuery: true,
  });
  for (const target of [
    "https://evil.test/v1/proxy/orders/a",
    "//evil.test/v1/proxy/orders/a",
    "/v1/proxy/orders",
    "/v1/proxy/%6frders/a",
    "/v1/proxy/orders//evil.test/a",
    "/v1/proxy/orders/../a",
    "/v1/proxy/orders/%2e%2e/a",
    "/v1/proxy/orders/a%2fb",
    "/v1/proxy/orders/a\\b",
    "/v1/proxy/orders/a%zz",
  ]) {
    assert.throws(() => parseProxyTarget(target), target);
  }
});

function fakeSystem(): RuntimeSystem {
  return {
    id: "orders",
    origin: "https://example.com",
    enabled: true,
    allowedHeaders: ["x-vendor-id"],
    credentialType: null,
    injectionName: null,
    credential: null,
    updatedAt: new Date(0).toISOString(),
  };
}

test("filters request headers and honors validated custom headers", () => {
  const request = {
    headers: {
      accept: "application/json",
      authorization: "caller-secret",
      cookie: "session=secret",
      host: "evil.test",
      forwarded: "for=evil",
      "x-forwarded-for": "10.0.0.1",
      connection: "keep-alive, x-remove",
      "x-remove": "hidden",
      "x-vendor-id": "allowed",
      "x-not-allowed": "hidden",
    },
  } as never;
  assert.deepEqual(forwardedRequestHeaders(request, fakeSystem()), {
    accept: "application/json",
    "x-vendor-id": "allowed",
    "user-agent": "proxify/1.0",
  });
});

test("rejects credential overrides and appends query credentials without rewriting", () => {
  const request = { headers: { "x-api-key": "caller" } } as never;
  assert.throws(() =>
    assertCredentialNotSupplied(request, "a=1", {
      type: "api-key-header",
      name: "x-api-key",
      value: "server",
    }),
  );
  assert.throws(() =>
    assertCredentialNotSupplied({ headers: {} } as never, "a=1&key=caller&key=two", {
      type: "api-key-query",
      name: "key",
      value: "server",
    }),
  );
  assert.throws(() =>
    assertCredentialNotSupplied({ headers: {} } as never, "a=1;key=caller", {
      type: "api-key-query",
      name: "key",
      value: "server",
    }),
  );
  assert.deepEqual(
    injectCredential({}, "/resource", "a=%2F&b=2", {
      type: "api-key-query",
      name: "key",
      value: "s ecret",
    }),
    { headers: {}, path: "/resource?a=%2F&b=2&key=s%20ecret" },
  );
  assert.equal(injectCredential({}, "/resource", "", null, true).path, "/resource?");
});

test("accepts a raw bearer token from stdin while retaining JSON compatibility", () => {
  assert.deepEqual(
    parseCredentialStdin("bearer", undefined, Buffer.from("raw-secret\n")),
    { type: "bearer", token: "raw-secret" },
  );
  assert.deepEqual(
    parseCredentialStdin("bearer", undefined, Buffer.from('{"token":"json-secret"}')),
    { type: "bearer", token: "json-secret" },
  );
  assert.throws(() =>
    parseCredentialStdin("bearer", undefined, Buffer.from("line-one\nline-two")),
  );
  assert.throws(() =>
    parseCredentialStdin("bearer", "authorization", Buffer.from("raw-secret")),
  );
});

test("validates exact credential stdin schemas without accepting secrets as metadata", () => {
  assert.deepEqual(
    parseCredentialInput("basic", undefined, Buffer.from('{"username":"user","password":"pass"}')),
    { type: "basic", username: "user", password: "pass" },
  );
  assert.deepEqual(
    parseCredentialInput("api-key-header", "X-API-Key", Buffer.from('{"value":"value"}')),
    { type: "api-key-header", name: "x-api-key", value: "value" },
  );
  assert.throws(() =>
    parseCredentialInput("bearer", undefined, Buffer.from('{"token":"secret","extra":true}')),
  );
  assert.throws(() =>
    parseCredentialInput("api-key-header", "Host", Buffer.from('{"value":"secret"}')),
  );
  assert.throws(() =>
    parseCredentialInput("bearer", undefined, Buffer.from('{"token":"bad\\nvalue"}')),
  );
  assert.equal(isJsonMediaType("application/json; malformed"), false);
});
