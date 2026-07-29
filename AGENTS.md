# Repository Guidelines

## Overview

Proxify is a Node.js/TypeScript credential-proxy sidecar. It loads trusted realm definitions at startup and exposes a loopback-only API that performs allowlisted upstream requests without revealing credentials to the calling process.

## Architecture

- `apps/server/src/app.ts` — Express boundary, startup wiring, and `POST /:realm/action`.
- `apps/server/src/db.ts` — exported typed in-memory realm map.
- `apps/server/src/service.ts` — Zod schemas, config loading, realm lookup, regex authorization, and upstream execution.
- `apps/server/src/service.test.ts` — Vitest unit tests with injected `fetch`.
- `apps/server/realms.example.json` — startup configuration example.

Keep HTTP mapping in `app.ts`, storage in `db.ts`, and domain/proxy behavior in exported functions from `service.ts`. Prefer functional modules over classes or service containers.

## Startup Configuration

Set `REALMS_CONFIG_FILE` to a JSON file containing an array of realms:

```json
[
  {
    "name": "github",
    "domain": "https://api.github.com",
    "apikeyEnv": "GITHUB_API_KEY",
    "allow": {
      "GET": ["repos/.*"]
    }
  }
]
```

`apikeyEnv` names a sidecar environment variable; never put the credential value in the config file. Missing referenced variables, duplicate realms, invalid HTTPS domains, and invalid regex patterns must fail startup.

Allowlist values are full JavaScript regular expressions. `repos/.*` matches all repository paths; `repos/octocat/example` is an exact match. Methods absent from `allow` are denied.

## API and Security Invariants

`POST /:realm/action` accepts:

```json
{
  "method": "GET",
  "action": "repos/octocat/Spoon-Knife/issues"
}
```

- There is no runtime realm-creation endpoint.
- Bind only to `127.0.0.1`.
- Require HTTPS realm domains and keep redirects disabled.
- Validate untrusted input with Zod before lookup or proxying.
- Authorize the normalized action against the configured regex for its method.
- Add `Authorization: Bearer <apikey>` only inside the proxy request.
- Never return or log credentials.
- Preserve upstream status, body, and content type.

## Development

Use Node.js `24.18.0` and pnpm `11.13.1`. Run dependency operations from the repository root and treat the root lockfile as authoritative.

```sh
nvm use
corepack enable
pnpm install
pnpm test
pnpm exec tsc --project apps/server/tsconfig.json --noEmit
```

Run locally with:

```sh
REALMS_CONFIG_FILE=apps/server/realms.example.json \
GITHUB_API_KEY=test-key \
pnpm --filter server dev
```

Code style is strict TypeScript, NodeNext ESM, two-space indentation, double quotes, semicolons, trailing commas, early-return guards, and narrow derived types.

## Testing

Use Vitest and colocated `*.test.ts` files. Tests should:

- clear the exported `db` between cases;
- inject a mocked `fetch` into `executeRealmAction`;
- cover validation, missing realms, allow/deny rules, credential headers, redirect settings, upstream failures, and config loading;
- make no external network calls.
