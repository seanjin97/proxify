import { loadRuntimeConfig, decodeMasterKey } from "./config.ts";
import { parseCredentialInput } from "./credentials.ts";
import { errorMessage, ProxifyError } from "./errors.ts";
import { Store } from "./store.ts";
import { CREDENTIAL_TYPES, type CredentialType } from "./types.ts";

const USAGE = `Usage:
  proxify system add <id> <https-origin> [--allow-header <name> ...] [--disabled]
  proxify system update <id> [--origin <https-origin>] [--allow-header <name> ... | --clear-allowed-headers]
  proxify system enable <id>
  proxify system disable <id>
  proxify system remove <id>
  proxify system list
  proxify credential set <id> <bearer|basic|api-key-header|api-key-query> [--name <name>]
  proxify credential clear <id>
  proxify credential status <id>

Credential set reads JSON exclusively from stdin:
  bearer:        {"token":"..."}
  basic:         {"username":"...","password":"..."}
  api-key-*:     {"value":"..."}`;

interface ParsedOptions {
  values: Map<string, string[]>;
  flags: Set<string>;
}

function parseOptions(
  args: string[],
  valueNames: ReadonlySet<string>,
  flagNames: ReadonlySet<string>,
): ParsedOptions {
  const values = new Map<string, string[]>();
  const flags = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (valueNames.has(argument)) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new ProxifyError(`${argument} requires a value`, "INVALID_ARGUMENTS");
      }
      values.set(argument, [...(values.get(argument) ?? []), value]);
      index += 1;
    } else if (flagNames.has(argument)) {
      if (flags.has(argument)) {
        throw new ProxifyError(`${argument} was specified more than once`, "INVALID_ARGUMENTS");
      }
      flags.add(argument);
    } else {
      throw new ProxifyError("Unknown option", "INVALID_ARGUMENTS");
    }
  }
  return { values, flags };
}

function exactly(args: string[], count: number): void {
  if (args.length !== count) {
    throw new ProxifyError("Invalid command arguments", "INVALID_ARGUMENTS");
  }
}

async function readCredentialStdin(): Promise<Buffer> {
  if (process.stdin.isTTY) {
    throw new ProxifyError(
      "Credential JSON must be redirected or piped through stdin",
      "STDIN_REQUIRED",
    );
  }
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of process.stdin) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      chunks.push(bytes);
      total += bytes.length;
      if (total > 1_048_576) {
        throw new ProxifyError(
          "Credential input must be no larger than 1 MiB",
          "INVALID_CREDENTIAL",
        );
      }
    }
    return Buffer.concat(chunks, total);
  } finally {
    for (const chunk of chunks) chunk.fill(0);
  }
}

function output(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function runSystemCommand(store: Store, args: string[]): Promise<void> {
  const command = args.shift();
  switch (command) {
    case "add": {
      if (args.length < 2) throw new ProxifyError("System add requires ID and origin", "INVALID_ARGUMENTS");
      const id = args.shift()!;
      const origin = args.shift()!;
      const options = parseOptions(args, new Set(["--allow-header"]), new Set(["--disabled"]));
      const result = store.addSystem({
        id,
        origin,
        enabled: !options.flags.has("--disabled"),
        allowedHeaders: options.values.get("--allow-header") ?? [],
      });
      output({ systemId: id, created: result.created });
      return;
    }
    case "update": {
      if (args.length < 1) throw new ProxifyError("System update requires ID", "INVALID_ARGUMENTS");
      const id = args.shift()!;
      const options = parseOptions(
        args,
        new Set(["--origin", "--allow-header"]),
        new Set(["--clear-allowed-headers"]),
      );
      const origins = options.values.get("--origin") ?? [];
      if (origins.length > 1) throw new ProxifyError("--origin can be specified only once", "INVALID_ARGUMENTS");
      const headers = options.values.get("--allow-header");
      if (headers !== undefined && options.flags.has("--clear-allowed-headers")) {
        throw new ProxifyError(
          "--allow-header and --clear-allowed-headers are mutually exclusive",
          "INVALID_ARGUMENTS",
        );
      }
      const origin = origins[0];
      const allowedHeaders = options.flags.has("--clear-allowed-headers") ? [] : headers;
      if (origin === undefined && allowedHeaders === undefined) {
        throw new ProxifyError("System update requires at least one change", "INVALID_ARGUMENTS");
      }
      store.updateSystem(id, {
        ...(origin === undefined ? {} : { origin }),
        ...(allowedHeaders === undefined ? {} : { allowedHeaders }),
      });
      output({ systemId: id, updated: true });
      return;
    }
    case "enable":
    case "disable": {
      exactly(args, 1);
      store.setEnabled(args[0]!, command === "enable");
      output({ systemId: args[0], enabled: command === "enable" });
      return;
    }
    case "remove": {
      exactly(args, 1);
      const result = store.removeSystem(args[0]!);
      output({ systemId: args[0], removed: result.removed });
      return;
    }
    case "list":
      exactly(args, 0);
      output(store.listSystems());
      return;
    default:
      throw new ProxifyError("Unknown system command", "INVALID_ARGUMENTS");
  }
}

function isCredentialType(value: string): value is CredentialType {
  return (CREDENTIAL_TYPES as readonly string[]).includes(value);
}

async function runCredentialCommand(store: Store, args: string[]): Promise<void> {
  const command = args.shift();
  switch (command) {
    case "set": {
      if (args.length < 2) {
        throw new ProxifyError("Credential set requires a system ID and type", "INVALID_ARGUMENTS");
      }
      const id = args.shift()!;
      const typeInput = args.shift()!;
      if (!isCredentialType(typeInput)) {
        throw new ProxifyError("Unknown credential type", "INVALID_ARGUMENTS");
      }
      const options = parseOptions(args, new Set(["--name"]), new Set());
      const names = options.values.get("--name") ?? [];
      if (names.length > 1) throw new ProxifyError("--name can be specified only once", "INVALID_ARGUMENTS");
      const input = await readCredentialStdin();
      try {
        const credential = parseCredentialInput(typeInput, names[0], input);
        store.setCredential(id, credential);
        output({
          systemId: id,
          configured: true,
          type: credential.type,
          injectionName:
            credential.type === "bearer" || credential.type === "basic"
              ? "authorization"
              : credential.name,
        });
      } finally {
        input.fill(0);
      }
      return;
    }
    case "clear":
      exactly(args, 1);
      store.clearCredential(args[0]!);
      output({ systemId: args[0], configured: false });
      return;
    case "status": {
      exactly(args, 1);
      const record = store.listSystems().find((system) => system.id === args[0]);
      if (record === undefined) throw new ProxifyError("Unknown system", "UNKNOWN_SYSTEM");
      output({
        systemId: record.id,
        configured: record.credentialType !== null,
        type: record.credentialType,
        injectionName: record.injectionName,
      });
      return;
    }
    default:
      throw new ProxifyError("Unknown credential command", "INVALID_ARGUMENTS");
  }
}

export async function cliMain(args = process.argv.slice(2)): Promise<number> {
  if (args[0] === "--help" || args[0] === "-h") {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  let key: Buffer | undefined;
  let store: Store | undefined;
  try {
    key = decodeMasterKey(process.env.PROXIFY_MASTER_KEY);
    delete process.env.PROXIFY_MASTER_KEY;
    if (key === undefined) {
      throw new ProxifyError("PROXIFY_MASTER_KEY is required", "INVALID_MASTER_KEY");
    }
    const config = loadRuntimeConfig();
    store = new Store(config.databasePath, key);
    key.fill(0);
    key = undefined;
    store.assertReady();
    const group = args.shift();
    if (group === "system") await runSystemCommand(store, args);
    else if (group === "credential") await runCredentialCommand(store, args);
    else throw new ProxifyError("Unknown command", "INVALID_ARGUMENTS");
    return 0;
  } catch (error) {
    process.stderr.write(`proxify: ${errorMessage(error)}\n`);
    if (error instanceof ProxifyError && error.code === "INVALID_ARGUMENTS") {
      process.stderr.write(`${USAGE}\n`);
    }
    return 1;
  } finally {
    key?.fill(0);
    store?.close();
  }
}
