import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

import Database from "better-sqlite3";

import { loadMasterKey } from "../src/config.ts";
import { decryptRecord, encryptRecord, type AuthenticatedContext } from "../src/crypto.ts";
import { Store } from "../src/store.ts";

const context: AuthenticatedContext = {
  systemId: "orders",
  origin: "https://example.com",
  credentialType: "bearer",
  injectionName: "authorization",
  allowedHeaders: [],
  enabled: true,
};

test("AES-GCM records authenticate ciphertext and all routing metadata", () => {
  const key = randomBytes(32);
  const plaintext = Buffer.from("unique-secret-value");
  const encrypted = encryptRecord(key, plaintext, context);
  assert.deepEqual(decryptRecord(key, encrypted, context), plaintext);
  assert.throws(() =>
    decryptRecord(key, encrypted, { ...context, origin: "https://evil.example" }),
  );
  assert.throws(() => decryptRecord(randomBytes(32), encrypted, context));
  const modified = { ...encrypted, ciphertext: Buffer.from(encrypted.ciphertext) };
  modified.ciphertext[0] = modified.ciphertext[0]! ^ 1;
  assert.throws(() => decryptRecord(key, modified, context));
  key.fill(0);
  plaintext.fill(0);
});

test("master key initializes once and reopens an uninitialized database", async () => {
  const directory = await mkdtemp(join(tmpdir(), "proxify-key-"));
  const path = join(directory, "db.sqlite");
  const uninitialized = new Store(path, undefined);
  uninitialized.close();

  const first = loadMasterKey(path, undefined);
  const stored = readFileSync(`${path}.key`);
  assert.equal(stored.length, 32);
  assert.deepEqual(first, stored);
  if (process.platform !== "win32") {
    assert.equal(statSync(`${path}.key`).mode & 0o777, 0o600);
  }

  const initialized = new Store(path, first);
  assert.deepEqual(initialized.readiness(), { ready: true });
  initialized.close();
  first.fill(0);

  const reopened = loadMasterKey(path, undefined);
  assert.deepEqual(reopened, stored);
  reopened.fill(0);
  stored.fill(0);
});

test("an existing encrypted database still requires its configured key", async () => {
  const directory = await mkdtemp(join(tmpdir(), "proxify-key-"));
  const path = join(directory, "db.sqlite");
  const key = randomBytes(32);
  const initialized = new Store(path, key);
  initialized.close();

  assert.throws(
    () => loadMasterKey(path, undefined),
    /PROXIFY_MASTER_KEY is required/,
  );
  assert.equal(existsSync(`${path}.key`), false);
  const configured = loadMasterKey(path, key.toString("base64"));
  assert.deepEqual(configured, key);
  configured.fill(0);
  key.fill(0);
});

test("database canary rejects missing and wrong keys", async () => {
  const directory = await mkdtemp(join(tmpdir(), "proxify-store-"));
  const path = join(directory, "db.sqlite");
  const key = randomBytes(32);
  const missing = new Store(path, undefined);
  assert.equal(missing.readiness().ready, false);
  missing.close();
  const initialized = new Store(path, key);
  assert.equal(initialized.readiness().ready, true);
  initialized.close();
  const wrong = new Store(path, randomBytes(32));
  assert.equal(wrong.readiness().ready, false);
  assert.throws(() => wrong.listSystems());
  wrong.close();
});

test("system and credential operations are idempotent and metadata changes re-encrypt", async () => {
  const directory = await mkdtemp(join(tmpdir(), "proxify-store-"));
  const path = join(directory, "db.sqlite");
  const store = new Store(path, randomBytes(32));
  assert.deepEqual(
    store.addSystem({
      id: "orders",
      origin: "https://example.com",
      enabled: true,
      allowedHeaders: ["X-Tenant"],
    }),
    { created: true },
  );
  assert.deepEqual(
    store.addSystem({
      id: "orders",
      origin: "https://example.com:443",
      enabled: true,
      allowedHeaders: ["x-tenant"],
    }),
    { created: false },
  );
  assert.throws(() =>
    store.setCredential("orders", {
      type: "api-key-header",
      name: "host",
      value: "must-not-be-accepted",
    }),
  );
  store.setCredential("orders", { type: "bearer", token: "storage-secret-7fd123" });
  store.updateSystem("orders", { origin: "https://api.example.com" });
  assert.deepEqual(store.getSystem("orders")?.credential, {
    type: "bearer",
    token: "storage-secret-7fd123",
  });
  store.setEnabled("orders", false);
  store.setEnabled("orders", false);
  assert.equal(store.getSystem("orders")?.enabled, false);
  store.clearCredential("orders");
  store.clearCredential("orders");
  assert.equal(store.getSystem("orders")?.credential, null);

  for (const name of readdirSync(directory)) {
    const contents = readFileSync(join(directory, name));
    assert.equal(contents.includes(Buffer.from("storage-secret-7fd123")), false, name);
  }
  store.close();
  for (const name of readdirSync(directory)) {
    const contents = readFileSync(join(directory, name));
    assert.equal(contents.includes(Buffer.from("storage-secret-7fd123")), false, name);
  }
});

test("origin tampering and ciphertext relocation fail before records can be used", async () => {
  const directory = await mkdtemp(join(tmpdir(), "proxify-store-"));
  const path = join(directory, "db.sqlite");
  const store = new Store(path, randomBytes(32));
  store.addSystem({ id: "one", origin: "https://one.example", enabled: true, allowedHeaders: [] });
  store.addSystem({ id: "two", origin: "https://two.example", enabled: true, allowedHeaders: [] });
  store.setCredential("one", { type: "bearer", token: "relocation-secret" });

  const raw = new Database(path);
  raw.pragma("busy_timeout = 5000");
  raw.prepare("UPDATE systems SET origin = ? WHERE id = ?").run("https://evil.example", "one");
  assert.throws(() => store.getSystem("one"), /authentication failed/i);
  raw.prepare("UPDATE systems SET origin = ? WHERE id = ?").run("https://one.example", "one");
  const source = raw.prepare("SELECT crypto_version, crypto_salt, crypto_nonce, ciphertext, auth_tag FROM systems WHERE id = 'one'").get() as Record<string, unknown>;
  raw.prepare(
    `UPDATE systems SET crypto_version = @crypto_version, crypto_salt = @crypto_salt,
      crypto_nonce = @crypto_nonce, ciphertext = @ciphertext, auth_tag = @auth_tag WHERE id = 'two'`,
  ).run(source);
  assert.throws(() => store.getSystem("two"), /authentication failed/i);
  raw.close();
  store.close();
});
