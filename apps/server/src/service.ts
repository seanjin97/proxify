import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import * as z from "zod";
import { db, HTTP_METHODS, type HttpMethod, type Realm } from "#db";

const HttpMethodSchema = z.enum(HTTP_METHODS);

export const RealmNameSchema = z.string().min(1);

const ActionSchema = z
  .string()
  .min(1)
  .transform((action) => action.replace(/^\/+/, ""))
  .pipe(z.string().min(1));

const ActionPatternSchema = z.string().min(1).refine(
  (pattern) => {
    try {
      new RegExp(`^(?:${pattern})$`);
      return true;
    } catch {
      return false;
    }
  },
  {
    message: "Invalid action regular expression",
  },
);

const RealmAllowlistSchema = z.partialRecord(
  HttpMethodSchema,
  z.array(ActionPatternSchema).min(1),
);

const HttpsUrlSchema = z.httpUrl().refine(
  (url) => new URL(url).protocol === "https:",
  {
    message: "Domain must use HTTPS",
  },
);

const CreateRealmSchema = z.object({
  name: RealmNameSchema,
  domain: HttpsUrlSchema,
  apikey: z.string().min(1).optional(),
  allow: RealmAllowlistSchema,
});

const RealmSchema = CreateRealmSchema.extend({
  id: z.uuid(),
});

const RealmConfigFileSchema = z.array(
  CreateRealmSchema.omit({ apikey: true }).extend({
    apikeyEnv: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
      .optional(),
  }),
);

export const RealmActionSchema = z.object({
  action: ActionSchema,
  method: HttpMethodSchema,
});

const createRealm = (input: unknown): Realm => {
  const data = CreateRealmSchema.parse(input);

  if (db.has(data.name)) {
    throw new Error(`Realm "${data.name}" already exists`);
  }

  const realm = RealmSchema.parse({
    ...data,
    id: randomUUID(),
  });

  db.set(realm.name, realm);
  return realm;
};

export const findRealm = (name: string): Realm | undefined => db.get(name);

export const isActionAllowed = (
  realm: Realm,
  method: HttpMethod,
  action: string,
): boolean =>
  realm.allow[method]?.some((pattern) =>
    new RegExp(`^(?:${pattern})$`).test(action),
  ) ?? false;

type RealmActionResult =
  | {
      kind: "json";
      status: number;
      body: {
        error?: string;
        errors?: z.core.$ZodIssue[];
      };
    }
  | {
      kind: "upstream";
      status: number;
      body: string;
      contentType: string | null;
    };

export async function executeRealmAction(
  realmInput: unknown,
  actionInput: unknown,
  fetcher: typeof fetch = fetch,
): Promise<RealmActionResult> {
  const realmResult = RealmNameSchema.safeParse(realmInput);

  if (!realmResult.success) {
    return {
      kind: "json",
      status: 400,
      body: { errors: realmResult.error.issues },
    };
  }

  const actionResult = RealmActionSchema.safeParse(actionInput);

  if (!actionResult.success) {
    return {
      kind: "json",
      status: 422,
      body: { errors: actionResult.error.issues },
    };
  }

  const realm = findRealm(realmResult.data);

  if (!realm) {
    return {
      kind: "json",
      status: 404,
      body: { error: "Realm not found" },
    };
  }

  if (
    !isActionAllowed(
      realm,
      actionResult.data.method,
      actionResult.data.action,
    )
  ) {
    return {
      kind: "json",
      status: 403,
      body: { error: "Action is not allowed for this realm" },
    };
  }

  const targetUrl = `${realm.domain.replace(/\/+$/, "")}/${actionResult.data.action}`;
  const headers = realm.apikey
    ? { Authorization: `Bearer ${realm.apikey}` }
    : undefined;

  try {
    const upstreamResponse = await fetcher(targetUrl, {
      method: actionResult.data.method,
      headers,
      redirect: "error",
    });

    return {
      kind: "upstream",
      status: upstreamResponse.status,
      body: await upstreamResponse.text(),
      contentType: upstreamResponse.headers.get("content-type"),
    };
  } catch {
    return {
      kind: "json",
      status: 502,
      body: { error: "Unable to reach upstream service" },
    };
  }
}

export function loadConfiguredRealms(
  configFile: string | undefined,
  environment: NodeJS.ProcessEnv,
) {
  if (!configFile) {
    return;
  }

  const config = RealmConfigFileSchema.parse(
    JSON.parse(readFileSync(configFile, "utf8")),
  );

  for (const { apikeyEnv, ...realm } of config) {
    const apikey = apikeyEnv ? environment[apikeyEnv] : undefined;

    if (apikeyEnv && !apikey) {
      throw new Error(
        `Environment variable "${apikeyEnv}" is required by realm "${realm.name}"`,
      );
    }

    createRealm({
      ...realm,
      apikey,
    });
  }
}
