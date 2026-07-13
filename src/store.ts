import { chmodSync } from "node:fs";

import Database from "better-sqlite3";

import {
  CANARY_CONTEXT,
  CANARY_PLAINTEXT,
  decryptRecord,
  encryptRecord,
  type AuthenticatedContext,
  type EncryptedRecord,
} from "./crypto.ts";
import {
  credentialInjectionName,
  deserializeCredential,
  normalizeCredential,
  serializeCredential,
} from "./credentials.ts";
import { ProxifyError } from "./errors.ts";
import type {
  Credential,
  CredentialType,
  RuntimeSystem,
  SystemInput,
  SystemRecord,
  SystemUpdate,
} from "./types.ts";
import {
  normalizeAllowedHeaders,
  normalizeOrigin,
  validateSystemId,
} from "./validation.ts";

interface SystemRow {
  id: string;
  origin: string;
  enabled: number;
  allowed_headers: string;
  credential_type: string | null;
  injection_name: string | null;
  crypto_version: number;
  crypto_salt: Buffer;
  crypto_nonce: Buffer;
  ciphertext: Buffer;
  auth_tag: Buffer;
  updated_at: string;
}

interface CanaryRow {
  crypto_version: number;
  crypto_salt: Buffer;
  crypto_nonce: Buffer;
  ciphertext: Buffer;
  auth_tag: Buffer;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS database_metadata (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    crypto_version INTEGER NOT NULL,
    crypto_salt BLOB NOT NULL,
    crypto_nonce BLOB NOT NULL,
    ciphertext BLOB NOT NULL,
    auth_tag BLOB NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS systems (
    id TEXT PRIMARY KEY,
    origin TEXT NOT NULL,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    allowed_headers TEXT NOT NULL,
    credential_type TEXT,
    injection_name TEXT,
    crypto_version INTEGER NOT NULL,
    crypto_salt BLOB NOT NULL,
    crypto_nonce BLOB NOT NULL,
    ciphertext BLOB NOT NULL,
    auth_tag BLOB NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (
      (credential_type IS NULL AND injection_name IS NULL) OR
      (credential_type IN ('bearer', 'basic', 'api-key-header', 'api-key-query') AND injection_name IS NOT NULL)
    )
  ) STRICT;
`;

function encryptedRecord(row: SystemRow | CanaryRow): EncryptedRecord {
  return {
    version: row.crypto_version,
    salt: row.crypto_salt,
    nonce: row.crypto_nonce,
    ciphertext: row.ciphertext,
    tag: row.auth_tag,
  };
}

function parseAllowedHeaders(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      !Array.isArray(parsed) ||
      !parsed.every((item) => typeof item === "string")
    ) {
      throw new Error("invalid");
    }
    const normalized = normalizeAllowedHeaders(parsed);
    if (JSON.stringify(normalized) !== JSON.stringify(parsed)) throw new Error("invalid");
    return normalized;
  } catch {
    throw new ProxifyError(
      "Stored system configuration is invalid",
      "CORRUPT_DATABASE",
    );
  }
}

function credentialType(value: string | null): CredentialType | null {
  if (
    value === null ||
    value === "bearer" ||
    value === "basic" ||
    value === "api-key-header" ||
    value === "api-key-query"
  ) {
    return value;
  }
  throw new ProxifyError(
    "Stored credential metadata is invalid",
    "CORRUPT_DATABASE",
  );
}

function rowContext(row: SystemRow): AuthenticatedContext {
  return {
    systemId: row.id,
    origin: row.origin,
    credentialType: row.credential_type ?? "none",
    injectionName: row.injection_name ?? "",
    allowedHeaders: parseAllowedHeaders(row.allowed_headers),
    enabled: row.enabled === 1,
  };
}

function publicRecord(row: SystemRow): SystemRecord {
  return {
    id: row.id,
    origin: row.origin,
    enabled: row.enabled === 1,
    allowedHeaders: parseAllowedHeaders(row.allowed_headers),
    credentialType: credentialType(row.credential_type),
    injectionName: row.injection_name,
    updatedAt: row.updated_at,
  };
}

function now(): string {
  return new Date().toISOString();
}

export class Store {
  readonly #database: Database.Database;
  readonly #masterKey: Buffer | undefined;
  readonly #path: string;
  #canaryReady = false;
  #canaryCheckedAt = 0;

  constructor(path: string, masterKey: Buffer | undefined) {
    this.#path = path;
    this.#masterKey = masterKey === undefined ? undefined : Buffer.from(masterKey);
    let database: Database.Database;
    try {
      database = new Database(path);
    } catch (error) {
      this.#masterKey?.fill(0);
      throw error;
    }
    this.#database = database;
    try {
      this.#database.pragma("journal_mode = WAL");
      this.#database.pragma("synchronous = NORMAL");
      this.#database.pragma("foreign_keys = ON");
      this.#database.pragma("busy_timeout = 5000");
      this.#database.exec(SCHEMA);
      this.#initializeFreshDatabase();
    } catch (error) {
      try {
        this.#database.close();
      } catch {
        // Preserve the initialization error.
      }
      this.#masterKey?.fill(0);
      throw error;
    }
    try {
      chmodSync(path, 0o600);
    } catch {
      // Some virtual filesystems do not support chmod. The process umask remains restrictive.
    }
    this.#refreshCanary();
  }

  #initializeFreshDatabase(): void {
    const version = this.#database.pragma("user_version", { simple: true }) as number;
    if (version > 1) {
      throw new ProxifyError("Database schema is newer than this Proxify build", "SCHEMA_VERSION");
    }
    if (version === 1 || this.#masterKey === undefined) return;
    const encrypted = encryptRecord(this.#masterKey, CANARY_PLAINTEXT, CANARY_CONTEXT);
    this.#database.transaction(() => {
      this.#database
        .prepare(
          `INSERT INTO database_metadata
            (singleton, crypto_version, crypto_salt, crypto_nonce, ciphertext, auth_tag)
           VALUES (1, ?, ?, ?, ?, ?)`,
        )
        .run(
          encrypted.version,
          encrypted.salt,
          encrypted.nonce,
          encrypted.ciphertext,
          encrypted.tag,
        );
      this.#database.pragma("user_version = 1");
    })();
  }

  #verifyCanary(): boolean {
    if (this.#masterKey === undefined) return false;
    try {
      const version = this.#database.pragma("user_version", { simple: true }) as number;
      if (version !== 1) return false;
      const row = this.#database
        .prepare("SELECT * FROM database_metadata WHERE singleton = 1")
        .get() as CanaryRow | undefined;
      if (row === undefined) return false;
      const plaintext = decryptRecord(
        this.#masterKey,
        encryptedRecord(row),
        CANARY_CONTEXT,
      );
      try {
        return plaintext.equals(CANARY_PLAINTEXT);
      } finally {
        plaintext.fill(0);
      }
    } catch {
      return false;
    }
  }

  #refreshCanary(): void {
    this.#canaryReady = this.#verifyCanary();
    this.#canaryCheckedAt = performance.now();
  }

  readiness(): { ready: boolean } {
    this.#refreshCanary();
    return { ready: this.#canaryReady };
  }

  assertReady(): void {
    if (performance.now() - this.#canaryCheckedAt >= 1_000) this.#refreshCanary();
    if (!this.#canaryReady) {
      throw new ProxifyError(
        "Database is not ready; verify the master key and database integrity",
        "DATABASE_NOT_READY",
      );
    }
  }

  #key(): Buffer {
    if (this.#masterKey === undefined) {
      throw new ProxifyError("Master key is unavailable", "DATABASE_NOT_READY");
    }
    return this.#masterKey;
  }

  #findRow(id: string): SystemRow | undefined {
    return this.#database.prepare("SELECT * FROM systems WHERE id = ?").get(id) as
      | SystemRow
      | undefined;
  }

  #decrypt(row: SystemRow): Credential | null {
    const plaintext = decryptRecord(this.#key(), encryptedRecord(row), rowContext(row));
    try {
      return deserializeCredential(
        plaintext,
        credentialType(row.credential_type),
        row.injection_name,
      );
    } finally {
      plaintext.fill(0);
    }
  }

  #verify(row: SystemRow): void {
    const plaintext = decryptRecord(this.#key(), encryptedRecord(row), rowContext(row));
    plaintext.fill(0);
  }

  addSystem(input: SystemInput): { created: boolean } {
    this.assertReady();
    const id = validateSystemId(input.id);
    const origin = normalizeOrigin(input.origin);
    const allowedHeaders = normalizeAllowedHeaders(input.allowedHeaders);
    const operation = this.#database.transaction((): { created: boolean } => {
      const existing = this.#findRow(id);
      if (existing !== undefined) {
        this.#verify(existing);
        const record = publicRecord(existing);
        if (
          record.origin === origin &&
          record.enabled === input.enabled &&
          JSON.stringify(record.allowedHeaders) === JSON.stringify(allowedHeaders)
        ) {
          return { created: false };
        }
        throw new ProxifyError(
          "System already exists with different configuration; use system update",
          "SYSTEM_EXISTS",
        );
      }
      const context: AuthenticatedContext = {
        systemId: id,
        origin,
        credentialType: "none",
        injectionName: "",
        allowedHeaders,
        enabled: input.enabled,
      };
      const plaintext = serializeCredential(null);
      try {
        const encrypted = encryptRecord(this.#key(), plaintext, context);
        this.#database
          .prepare(
            `INSERT INTO systems
              (id, origin, enabled, allowed_headers, credential_type, injection_name,
               crypto_version, crypto_salt, crypto_nonce, ciphertext, auth_tag, updated_at)
             VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            origin,
            input.enabled ? 1 : 0,
            JSON.stringify(allowedHeaders),
            encrypted.version,
            encrypted.salt,
            encrypted.nonce,
            encrypted.ciphertext,
            encrypted.tag,
            now(),
          );
        return { created: true };
      } finally {
        plaintext.fill(0);
      }
    });
    return operation.immediate();
  }

  updateSystem(idInput: string, update: SystemUpdate): void {
    this.assertReady();
    const id = validateSystemId(idInput);
    this.#database.transaction(() => {
      const row = this.#findRow(id);
      if (row === undefined) throw new ProxifyError("Unknown system", "UNKNOWN_SYSTEM");
      const plaintext = decryptRecord(this.#key(), encryptedRecord(row), rowContext(row));
      try {
        const origin = update.origin === undefined ? row.origin : normalizeOrigin(update.origin);
        const allowedHeaders =
          update.allowedHeaders === undefined
            ? parseAllowedHeaders(row.allowed_headers)
            : normalizeAllowedHeaders(update.allowedHeaders);
        const context: AuthenticatedContext = {
          systemId: row.id,
          origin,
          credentialType: row.credential_type ?? "none",
          injectionName: row.injection_name ?? "",
          allowedHeaders,
          enabled: row.enabled === 1,
        };
        const encrypted = encryptRecord(this.#key(), plaintext, context);
        this.#database
          .prepare(
            `UPDATE systems SET origin = ?, allowed_headers = ?, crypto_version = ?,
              crypto_salt = ?, crypto_nonce = ?, ciphertext = ?, auth_tag = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            origin,
            JSON.stringify(allowedHeaders),
            encrypted.version,
            encrypted.salt,
            encrypted.nonce,
            encrypted.ciphertext,
            encrypted.tag,
            now(),
            id,
          );
      } finally {
        plaintext.fill(0);
      }
    })();
  }

  setEnabled(idInput: string, enabled: boolean): void {
    this.assertReady();
    const id = validateSystemId(idInput);
    this.#database.transaction(() => {
      const row = this.#findRow(id);
      if (row === undefined) throw new ProxifyError("Unknown system", "UNKNOWN_SYSTEM");
      const plaintext = decryptRecord(this.#key(), encryptedRecord(row), rowContext(row));
      try {
        if ((row.enabled === 1) === enabled) return;
        const context = { ...rowContext(row), enabled };
        const encrypted = encryptRecord(this.#key(), plaintext, context);
        this.#database
          .prepare(
            `UPDATE systems SET enabled = ?, crypto_version = ?, crypto_salt = ?,
              crypto_nonce = ?, ciphertext = ?, auth_tag = ?, updated_at = ? WHERE id = ?`,
          )
          .run(
            enabled ? 1 : 0,
            encrypted.version,
            encrypted.salt,
            encrypted.nonce,
            encrypted.ciphertext,
            encrypted.tag,
            now(),
            id,
          );
      } finally {
        plaintext.fill(0);
      }
    })();
  }

  removeSystem(idInput: string): { removed: boolean } {
    this.assertReady();
    const id = validateSystemId(idInput);
    return {
      removed: this.#database.prepare("DELETE FROM systems WHERE id = ?").run(id)
        .changes > 0,
    };
  }

  listSystems(): SystemRecord[] {
    this.assertReady();
    const rows = this.#database
      .prepare("SELECT * FROM systems ORDER BY id")
      .all() as SystemRow[];
    return rows.map((row) => {
      this.#verify(row);
      return publicRecord(row);
    });
  }

  getSystem(idInput: string): RuntimeSystem | undefined {
    this.assertReady();
    const id = validateSystemId(idInput);
    const row = this.#findRow(id);
    if (row === undefined) return undefined;
    const record = publicRecord(row);
    const credential = this.#decrypt(row);
    return { ...record, credential };
  }

  setCredential(idInput: string, credential: Credential): void {
    this.assertReady();
    const id = validateSystemId(idInput);
    const validatedCredential = normalizeCredential(credential);
    this.#database.transaction(() => {
      const row = this.#findRow(id);
      if (row === undefined) throw new ProxifyError("Unknown system", "UNKNOWN_SYSTEM");
      this.#verify(row);
      const injectionName = credentialInjectionName(validatedCredential);
      const plaintext = serializeCredential(validatedCredential);
      try {
        const context: AuthenticatedContext = {
          ...rowContext(row),
          credentialType: validatedCredential.type,
          injectionName,
        };
        const encrypted = encryptRecord(this.#key(), plaintext, context);
        this.#database
          .prepare(
            `UPDATE systems SET credential_type = ?, injection_name = ?, crypto_version = ?,
              crypto_salt = ?, crypto_nonce = ?, ciphertext = ?, auth_tag = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            validatedCredential.type,
            injectionName,
            encrypted.version,
            encrypted.salt,
            encrypted.nonce,
            encrypted.ciphertext,
            encrypted.tag,
            now(),
            id,
          );
      } finally {
        plaintext.fill(0);
      }
    })();
  }

  clearCredential(idInput: string): void {
    this.assertReady();
    const id = validateSystemId(idInput);
    this.#database.transaction(() => {
      const row = this.#findRow(id);
      if (row === undefined) throw new ProxifyError("Unknown system", "UNKNOWN_SYSTEM");
      this.#verify(row);
      if (row.credential_type === null) return;
      const plaintext = serializeCredential(null);
      try {
        const context: AuthenticatedContext = {
          ...rowContext(row),
          credentialType: "none",
          injectionName: "",
        };
        const encrypted = encryptRecord(this.#key(), plaintext, context);
        this.#database
          .prepare(
            `UPDATE systems SET credential_type = NULL, injection_name = NULL,
              crypto_version = ?, crypto_salt = ?, crypto_nonce = ?, ciphertext = ?,
              auth_tag = ?, updated_at = ? WHERE id = ?`,
          )
          .run(
            encrypted.version,
            encrypted.salt,
            encrypted.nonce,
            encrypted.ciphertext,
            encrypted.tag,
            now(),
            id,
          );
      } finally {
        plaintext.fill(0);
      }
    })();
  }

  configuredOrigins(): Set<string> {
    this.assertReady();
    const rows = this.#database
      .prepare("SELECT * FROM systems")
      .all() as SystemRow[];
    const result = new Set<string>();
    for (const row of rows) {
      this.#verify(row);
      if (row.enabled === 1) result.add(row.origin);
    }
    return result;
  }

  close(): void {
    try {
      this.#database.close();
    } finally {
      this.#masterKey?.fill(0);
      for (const suffix of ["-wal", "-shm"]) {
        try {
          chmodSync(`${this.#path}${suffix}`, 0o600);
        } catch {
          // The auxiliary file may not exist after a clean close.
        }
      }
    }
  }
}
