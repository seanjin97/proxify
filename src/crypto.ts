import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";

import { ProxifyError } from "./errors.ts";

export const CRYPTO_FORMAT_VERSION = 1;
const SALT_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HKDF_INFO = Buffer.from("proxify/record-key/v1", "utf8");

export interface AuthenticatedContext {
  systemId: string;
  origin: string;
  credentialType: string;
  injectionName: string;
  allowedHeaders: string[];
  enabled: boolean;
}

export interface EncryptedRecord {
  version: number;
  salt: Buffer;
  nonce: Buffer;
  ciphertext: Buffer;
  tag: Buffer;
}

function associatedData(context: AuthenticatedContext): Buffer {
  return Buffer.from(
    JSON.stringify({
      version: CRYPTO_FORMAT_VERSION,
      systemId: context.systemId,
      origin: context.origin,
      credentialType: context.credentialType,
      injectionName: context.injectionName,
      allowedHeaders: context.allowedHeaders,
      enabled: context.enabled,
    }),
    "utf8",
  );
}

function deriveRecordKey(masterKey: Buffer, salt: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", masterKey, salt, HKDF_INFO, 32));
}

export function encryptRecord(
  masterKey: Buffer,
  plaintext: Buffer,
  context: AuthenticatedContext,
): EncryptedRecord {
  const salt = randomBytes(SALT_BYTES);
  const nonce = randomBytes(NONCE_BYTES);
  const key = deriveRecordKey(masterKey, salt);
  const aad = associatedData(context);
  try {
    const cipher = createCipheriv("aes-256-gcm", key, nonce, {
      authTagLength: TAG_BYTES,
    });
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return {
      version: CRYPTO_FORMAT_VERSION,
      salt,
      nonce,
      ciphertext,
      tag: cipher.getAuthTag(),
    };
  } finally {
    key.fill(0);
    aad.fill(0);
  }
}

export function decryptRecord(
  masterKey: Buffer,
  record: EncryptedRecord,
  context: AuthenticatedContext,
): Buffer {
  if (
    record.version !== CRYPTO_FORMAT_VERSION ||
    !Buffer.isBuffer(record.salt) ||
    !Buffer.isBuffer(record.nonce) ||
    !Buffer.isBuffer(record.ciphertext) ||
    !Buffer.isBuffer(record.tag) ||
    record.salt.length !== SALT_BYTES ||
    record.nonce.length !== NONCE_BYTES ||
    record.tag.length !== TAG_BYTES
  ) {
    throw new ProxifyError(
      "Encrypted configuration authentication failed",
      "AUTHENTICATION_FAILED",
    );
  }
  const key = deriveRecordKey(masterKey, record.salt);
  const aad = associatedData(context);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, record.nonce, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(aad);
    decipher.setAuthTag(record.tag);
    return Buffer.concat([
      decipher.update(record.ciphertext),
      decipher.final(),
    ]);
  } catch {
    throw new ProxifyError(
      "Encrypted configuration authentication failed",
      "AUTHENTICATION_FAILED",
    );
  } finally {
    key.fill(0);
    aad.fill(0);
  }
}

export const CANARY_CONTEXT: AuthenticatedContext = {
  systemId: "__database_canary__",
  origin: "https://canary.invalid",
  credentialType: "canary",
  injectionName: "",
  allowedHeaders: [],
  enabled: false,
};

export const CANARY_PLAINTEXT = Buffer.from("proxify-database-canary-v1", "utf8");
