#!/usr/bin/env node
import { loadMasterKey, loadRuntimeConfig } from "./config.ts";
import { createProxifyServer } from "./server.ts";
import { Store } from "./store.ts";

process.umask(0o077);

const config = loadRuntimeConfig();
let key: Buffer | undefined;
let store: Store | undefined;
try {
  key = loadMasterKey(config.databasePath, process.env.PROXIFY_MASTER_KEY);
} catch {
  key = undefined;
}
delete process.env.PROXIFY_MASTER_KEY;
try {
  store = new Store(config.databasePath, key);
} catch {
  store = undefined;
} finally {
  key?.fill(0);
}

const proxify = createProxifyServer({ config, ...(store === undefined ? {} : { store }) });
proxify.server.listen(config.port, "127.0.0.1", () => {
  const address = proxify.server.address();
  const port = typeof address === "object" && address !== null ? address.port : config.port;
  process.stderr.write(`proxify listening on 127.0.0.1:${port}\n`);
});

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  try {
    await proxify.close();
  } finally {
    store?.close();
  }
}

process.once("SIGTERM", () => void shutdown());
process.once("SIGINT", () => void shutdown());
