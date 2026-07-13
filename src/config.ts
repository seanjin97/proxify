import { Buffer } from "node:buffer";
import { resolve } from "node:path";

import { ProxifyError } from "./errors.ts";

export interface RuntimeConfig {
  databasePath: string;
  port: number;
  maxInFlight: number;
  connectTimeoutMs: number;
  headersTimeoutMs: number;
  bodyTimeoutMs: number;
}

function integerEnvironment(
  environment: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const raw = environment[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^[0-9]+$/.test(raw)) {
    throw new ProxifyError(`${name} must be an integer`, "INVALID_CONFIG");
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new ProxifyError(
      `${name} must be between ${minimum} and ${maximum}`,
      "INVALID_CONFIG",
    );
  }
  return value;
}

export function loadRuntimeConfig(
  environment: NodeJS.ProcessEnv = process.env,
): RuntimeConfig {
  return {
    databasePath: resolve(environment.PROXIFY_DB_PATH ?? "proxify.sqlite"),
    port: integerEnvironment(environment, "PROXIFY_PORT", 8080, 0, 65_535),
    maxInFlight: integerEnvironment(
      environment,
      "PROXIFY_MAX_IN_FLIGHT",
      256,
      1,
      1_000_000,
    ),
    connectTimeoutMs: integerEnvironment(
      environment,
      "PROXIFY_CONNECT_TIMEOUT_MS",
      10_000,
      1,
      3_600_000,
    ),
    headersTimeoutMs: integerEnvironment(
      environment,
      "PROXIFY_HEADERS_TIMEOUT_MS",
      30_000,
      1,
      3_600_000,
    ),
    bodyTimeoutMs: integerEnvironment(
      environment,
      "PROXIFY_BODY_TIMEOUT_MS",
      300_000,
      1,
      86_400_000,
    ),
  };
}

export function decodeMasterKey(raw: string | undefined): Buffer | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (!/^[A-Za-z0-9+/]{43}=$/.test(raw)) {
    throw new ProxifyError(
      "PROXIFY_MASTER_KEY must be a base64-encoded 32-byte key",
      "INVALID_MASTER_KEY",
    );
  }
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32 || key.toString("base64") !== raw) {
    key.fill(0);
    throw new ProxifyError(
      "PROXIFY_MASTER_KEY must be a base64-encoded 32-byte key",
      "INVALID_MASTER_KEY",
    );
  }
  return key;
}
