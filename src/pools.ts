import { Pool } from "undici";

import type { RuntimeConfig } from "./config.ts";
import type { Store } from "./store.ts";

async function closePool(pool: Pool): Promise<void> {
  try {
    await pool.close();
  } catch {
    await pool.destroy();
  }
}

export class PoolManager {
  readonly #pools = new Map<string, Pool>();
  readonly #config: RuntimeConfig;
  readonly #store: Store | undefined;
  readonly #ca: string | undefined;
  readonly #sweepTimer: NodeJS.Timeout;

  constructor(config: RuntimeConfig, store: Store | undefined, ca?: string) {
    this.#config = config;
    this.#store = store;
    this.#ca = ca;
    this.#sweepTimer = setInterval(() => void this.#sweep(), 30_000);
    this.#sweepTimer.unref();
  }

  get(origin: string): Pool {
    const existing = this.#pools.get(origin);
    if (existing !== undefined) return existing;
    const options: ConstructorParameters<typeof Pool>[1] = {
      connections: 32,
      pipelining: 1,
      connectTimeout: this.#config.connectTimeoutMs,
      headersTimeout: this.#config.headersTimeoutMs,
      bodyTimeout: this.#config.bodyTimeoutMs,
    };
    if (this.#ca !== undefined) options.connect = { ca: this.#ca };
    const pool = new Pool(origin, options);
    this.#pools.set(origin, pool);
    return pool;
  }

  stats(origin: string): Pool.PoolStats | undefined {
    return this.#pools.get(origin)?.stats;
  }

  async #sweep(): Promise<void> {
    if (this.#store === undefined) return;
    let active: Set<string>;
    try {
      active = this.#store.configuredOrigins();
    } catch {
      return;
    }
    const closing: Promise<void>[] = [];
    for (const [origin, pool] of this.#pools) {
      if (!active.has(origin)) {
        this.#pools.delete(origin);
        closing.push(closePool(pool));
      }
    }
    await Promise.allSettled(closing);
  }

  async close(): Promise<void> {
    clearInterval(this.#sweepTimer);
    const pools = [...this.#pools.values()];
    this.#pools.clear();
    await Promise.allSettled(pools.map(closePool));
  }
}
