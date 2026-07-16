import { Buffer } from "node:buffer";

import { ProxifyError } from "./errors.ts";
import type { Credential, CredentialType } from "./types.ts";
import {
  validateCredentialHeaderName,
  validateOutboundHeaderValue,
  validateQueryCredentialName,
} from "./validation.ts";

const MAX_SECRET_INPUT_BYTES = 1_048_576;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, expected: string[]): boolean {
  const keys = Object.keys(value).sort();
  return keys.length === expected.length && keys.every((key, i) => key === expected[i]);
}

function requiredString(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ProxifyError(
      "Credential input contains a missing or empty field",
      "INVALID_CREDENTIAL",
    );
  }
  return value;
}

export function parseCredentialInput(
  type: CredentialType,
  injectionName: string | undefined,
  input: Buffer,
): Credential {
  if (input.length === 0 || input.length > MAX_SECRET_INPUT_BYTES) {
    throw new ProxifyError(
      "Credential input must be non-empty JSON no larger than 1 MiB",
      "INVALID_CREDENTIAL",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(input.toString("utf8"));
  } catch {
    throw new ProxifyError(
      "Credential stdin must contain valid JSON",
      "INVALID_CREDENTIAL",
    );
  }
  if (!isObject(parsed)) {
    throw new ProxifyError(
      "Credential stdin must contain a JSON object",
      "INVALID_CREDENTIAL",
    );
  }

  switch (type) {
    case "bearer": {
      if (injectionName !== undefined || !exactKeys(parsed, ["token"])) {
        throw new ProxifyError(
          "Bearer input must contain only a token field and does not accept --name",
          "INVALID_CREDENTIAL",
        );
      }
      const token = requiredString(parsed.token);
      validateOutboundHeaderValue("authorization", `Bearer ${token}`);
      return { type, token };
    }
    case "basic": {
      if (
        injectionName !== undefined ||
        !exactKeys(parsed, ["password", "username"])
      ) {
        throw new ProxifyError(
          "Basic input must contain only username and password fields and does not accept --name",
          "INVALID_CREDENTIAL",
        );
      }
      const username = requiredString(parsed.username);
      const password = requiredString(parsed.password);
      if (username.includes(":")) {
        throw new ProxifyError(
          "Basic credential username cannot contain a colon",
          "INVALID_CREDENTIAL",
        );
      }
      const bytes = Buffer.from(`${username}:${password}`, "utf8");
      try {
        validateOutboundHeaderValue(
          "authorization",
          `Basic ${bytes.toString("base64")}`,
        );
      } finally {
        bytes.fill(0);
      }
      return { type, username, password };
    }
    case "api-key-header": {
      if (injectionName === undefined || !exactKeys(parsed, ["value"])) {
        throw new ProxifyError(
          "API-key header input requires --name and a JSON object containing only value",
          "INVALID_CREDENTIAL",
        );
      }
      const name = validateCredentialHeaderName(injectionName);
      const value = requiredString(parsed.value);
      validateOutboundHeaderValue(name, value);
      return { type, name, value };
    }
    case "api-key-query": {
      if (injectionName === undefined || !exactKeys(parsed, ["value"])) {
        throw new ProxifyError(
          "API-key query input requires --name and a JSON object containing only value",
          "INVALID_CREDENTIAL",
        );
      }
      const name = validateQueryCredentialName(injectionName);
      const value = requiredString(parsed.value);
      return { type, name, value };
    }
  }
}

export function parseCredentialStdin(
  type: CredentialType,
  injectionName: string | undefined,
  input: Buffer,
): Credential {
  if (type !== "bearer") {
    return parseCredentialInput(type, injectionName, input);
  }

  let start = 0;
  while (
    input[start] === 0x20 ||
    input[start] === 0x09 ||
    input[start] === 0x0a ||
    input[start] === 0x0d
  ) {
    start += 1;
  }
  if (input[start] === 0x7b) {
    return parseCredentialInput(type, injectionName, input);
  }
  if (injectionName !== undefined) {
    throw new ProxifyError(
      "Bearer input does not accept --name",
      "INVALID_CREDENTIAL",
    );
  }
  if (input.length === 0 || input.length > MAX_SECRET_INPUT_BYTES) {
    throw new ProxifyError(
      "Bearer token must be non-empty and no larger than 1 MiB",
      "INVALID_CREDENTIAL",
    );
  }

  let end = input.length;
  if (input[end - 1] === 0x0a) {
    end -= 1;
    if (input[end - 1] === 0x0d) end -= 1;
  }
  const token = requiredString(input.toString("utf8", 0, end));
  validateOutboundHeaderValue("authorization", `Bearer ${token}`);
  return { type, token };
}

export function credentialInjectionName(credential: Credential): string {
  switch (credential.type) {
    case "bearer":
    case "basic":
      return "authorization";
    case "api-key-header":
    case "api-key-query":
      return credential.name;
  }
}

export function normalizeCredential(credential: Credential): Credential {
  let input: Buffer;
  let injectionName: string | undefined;
  switch (credential.type) {
    case "bearer":
      input = Buffer.from(JSON.stringify({ token: credential.token }), "utf8");
      break;
    case "basic":
      input = Buffer.from(
        JSON.stringify({ username: credential.username, password: credential.password }),
        "utf8",
      );
      break;
    case "api-key-header":
    case "api-key-query":
      injectionName = credential.name;
      input = Buffer.from(JSON.stringify({ value: credential.value }), "utf8");
      break;
    default:
      throw new ProxifyError("Unknown credential type", "INVALID_CREDENTIAL");
  }
  try {
    return parseCredentialInput(credential.type, injectionName, input);
  } finally {
    input.fill(0);
  }
}

export function serializeCredential(credential: Credential | null): Buffer {
  return Buffer.from(
    JSON.stringify(credential ?? { type: "none" }),
    "utf8",
  );
}

export function deserializeCredential(
  plaintext: Buffer,
  expectedType: CredentialType | null,
  expectedName: string | null,
): Credential | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext.toString("utf8"));
  } catch {
    throw new ProxifyError(
      "Encrypted credential is invalid",
      "INVALID_ENCRYPTED_CREDENTIAL",
    );
  }
  if (!isObject(parsed) || typeof parsed.type !== "string") {
    throw new ProxifyError(
      "Encrypted credential is invalid",
      "INVALID_ENCRYPTED_CREDENTIAL",
    );
  }
  if (expectedType === null) {
    if (parsed.type !== "none" || !exactKeys(parsed, ["type"])) {
      throw new ProxifyError(
        "Encrypted credential metadata does not match",
        "INVALID_ENCRYPTED_CREDENTIAL",
      );
    }
    return null;
  }
  if (parsed.type !== expectedType) {
    throw new ProxifyError(
      "Encrypted credential metadata does not match",
      "INVALID_ENCRYPTED_CREDENTIAL",
    );
  }
  const input = Buffer.from(
      JSON.stringify(
        expectedType === "bearer"
          ? { token: parsed.token }
          : expectedType === "basic"
            ? { username: parsed.username, password: parsed.password }
            : { value: parsed.value },
      ),
      "utf8",
  );
  try {
    const credential = parseCredentialInput(
      expectedType,
      expectedType.startsWith("api-key-") ? (expectedName ?? undefined) : undefined,
      input,
    );
    if (credentialInjectionName(credential) !== expectedName) {
      throw new ProxifyError(
        "Encrypted credential metadata does not match",
        "INVALID_ENCRYPTED_CREDENTIAL",
      );
    }
    return credential;
  } finally {
    input.fill(0);
  }
}
