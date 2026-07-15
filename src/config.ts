import { Buffer } from "node:buffer";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";

import Database from "better-sqlite3";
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

function masterKeyFileError(): ProxifyError {
  return new ProxifyError(
    "Master key file is invalid or unreadable",
    "INVALID_MASTER_KEY",
  );
}

function readMasterKeyFile(path: string): Buffer | undefined {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    const metadata = fstatSync(descriptor);
    if (
      !metadata.isFile() ||
      metadata.size !== 32 ||
      (process.platform !== "win32" && (metadata.mode & 0o077) !== 0)
    ) {
      throw masterKeyFileError();
    }
    return readFileSync(descriptor);
  } catch (error) {
    if (
      error instanceof ProxifyError ||
      (error as NodeJS.ErrnoException).code !== "ENOENT"
    ) {
      if (error instanceof ProxifyError) throw error;
      throw masterKeyFileError();
    }
    return undefined;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function initializeMasterKeyFile(path: string, candidate: Buffer): Buffer {
  const temporaryPath = `${path}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(
      temporaryPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );
    writeFileSync(descriptor, candidate);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    try {
      linkSync(temporaryPath, path);
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      const initialized = readMasterKeyFile(path);
      if (initialized === undefined) throw masterKeyFileError();
      return initialized;
    }
  } catch (error) {
    if (error instanceof ProxifyError) throw error;
    throw masterKeyFileError();
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
    try {
      unlinkSync(temporaryPath);
    } catch {
      // The temporary file may already be absent.
    }
  }
}

function databaseIsInitialized(path: string): boolean {
  if (!existsSync(path)) return false;
  let database: Database.Database | undefined;
  try {
    database = new Database(path, { fileMustExist: true, readonly: true });
    const version = database.pragma("user_version", { simple: true }) as number;
    return version !== 0;
  } catch {
    // An existing database that cannot be inspected must never get a new key.
    return true;
  } finally {
    try {
      database?.close();
    } catch {
      // Preserve the initialization decision.
    }
  }
}

export function loadMasterKey(
  databasePath: string,
  raw: string | undefined,
): Buffer {
  const path = `${databasePath}.key`;
  const configured = decodeMasterKey(raw);
  if (configured !== undefined) {
    if (databaseIsInitialized(databasePath)) return configured;
    const initialized = initializeMasterKeyFile(path, configured);
    if (initialized === configured) return configured;
    if (timingSafeEqual(initialized, configured)) {
      configured.fill(0);
      return initialized;
    }
    initialized.fill(0);
    configured.fill(0);
    throw new ProxifyError(
      "PROXIFY_MASTER_KEY does not match the initialized master key",
      "INVALID_MASTER_KEY",
    );
  }

  const initialized = readMasterKeyFile(path);
  if (initialized !== undefined) return initialized;
  if (databaseIsInitialized(databasePath)) {
    throw new ProxifyError(
      "PROXIFY_MASTER_KEY is required for this existing database",
      "INVALID_MASTER_KEY",
    );
  }

  const generated = randomBytes(32);
  try {
    const result = initializeMasterKeyFile(path, generated);
    if (result !== generated) generated.fill(0);
    return result;
  } catch (error) {
    generated.fill(0);
    throw error;
  }
}
