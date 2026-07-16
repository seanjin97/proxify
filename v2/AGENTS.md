# Repository Guidelines

## Project Overview

Proxify is currently a small interactive terminal dashboard, not yet a proxy implementation. It is a pnpm workspace with one Node.js/TypeScript CLI package built with React, Ink, and Meow. The UI greets an optional user name and exposes Home, About, Settings, and Help views.

## Architecture & Data Flow

Runtime flow is intentionally direct:

1. `apps/cli/src/cli.tsx` is the executable entry point. Meow parses `--name`.
2. Ink renders `<App name={cli.flags.name} />`.
3. `apps/cli/src/app.tsx` renders the header, `Sidebar`, and `Content` components.
4. `App` owns all state: selected navigation index, focused panel, and whether the detail panel is open. Typed props and callbacks pass state and behavior to child components.
5. Ink `useInput` handlers implement bounded arrow navigation, Tab focus switching, Enter/open, `x`/close, and Escape or `q`/close-then-exit behavior.

There is no networking, persistence, configuration loading, global store, service container, or async workflow. Keep state local unless a feature genuinely needs broader ownership. Ink provides input and lifecycle dependencies through hooks; component behavior is injected with typed props and callbacks.

## Key Directories

- `apps/cli/src/` — CLI entry point and Ink UI implementation.
- `apps/cli/dist/` — generated JavaScript and declarations; never edit or commit it.
- `apps/` — workspace application packages. Add future applications here; `pnpm-workspace.yaml` already includes `apps/*`.

No test, docs, examples, scripts, or CI directories currently exist.

## Development Commands

Run commands from the repository root:

```sh
nvm use
corepack enable
pnpm install
pnpm --filter proxify build
pnpm exec proxify --name Jane
```

Useful development compilation:

```sh
pnpm --filter proxify exec tsc --build --watch
```

- `pnpm --filter proxify build` removes `apps/cli/dist/` and runs a forced TypeScript project build. It is the required static check.
- There is no lint or format command.
- Root `pnpm test` is an intentionally failing placeholder, not a validation command.
- The help text in `apps/cli/src/cli.tsx` still references the scaffold name `my-ink-cli`; use the declared `proxify` binary in examples and commands.

## Code Conventions & Common Patterns

- TypeScript/TSX, strict typing, two-space indentation, double quotes, semicolons, and trailing commas in multiline constructs.
- `PascalCase` for components and prop types; `camelCase` for values and functions; callbacks use `on...`, setters use `set...`.
- Keep feature-local types, static data, and helper components private and colocated until another module needs them.
- Use early-return guards in input handlers and functional state setters when the next value depends on previous state.
- Preserve narrow types with literal unions, `as const`, and derived types such as `(typeof navItems)[number]` rather than duplicating string unions.
- This is NodeNext ESM. Relative TypeScript imports must use emitted `.js` extensions, for example `import App from "./app.js"`.
- Resolve unused locals and parameters; the compiler rejects them.
- No custom error-handling or async convention exists yet. Do not introduce wrappers, dependency-injection containers, or global state without a concrete need; handle failures at the boundary that can recover from them.

## Important Files

- `apps/cli/src/cli.tsx` — Node shebang, Meow flag definition, and Ink render call.
- `apps/cli/src/app.tsx` — complete UI, static navigation content, local React state, and keyboard interactions.
- `apps/cli/package.json` — ESM package, `proxify` binary, build script, and Ink/Meow/React dependencies.
- `tsconfig.base.json` — shared strict, composite, NodeNext TypeScript settings.
- `apps/cli/tsconfig.json` — React JSX compilation from `src/` to `dist/`.
- `pnpm-workspace.yaml` — `apps/*` topology, Node policy, exact-version policy, and local `proxify` override.
- `pnpm-lock.yaml` — authoritative workspace lockfile.
- `.nvmrc` — required Node version.

## Runtime/Tooling Preferences

- Node.js `24.18.0` is required by `.nvmrc` and workspace policy.
- Use pnpm `11.13.1`, pinned in root `package.json`; do not use npm, Yarn, or Bun.
- Install and update dependencies from the workspace root. `saveExact: true` requires exact versions, and `minimumReleaseAge: 1440` delays newly published packages by 24 hours.
- Treat root `pnpm-lock.yaml` as authoritative. `apps/cli/pnpm-lock.yaml` is inconsistent with current manifests; avoid package-local installs that update it instead of the workspace lock.
- No formatter, linter, bundler, task runner, or CI workflow is configured. Match nearby source style and use the package build as the static check.

## Testing & QA

No automated tests, test runner, coverage tooling, fixtures, mocks, or coverage threshold are configured. Do not report root `pnpm test` as passing or useful validation.

For source changes, first run:

```sh
pnpm --filter proxify build
```

For UI behavior changes, build and manually exercise `pnpm exec proxify --name Jane` in a terminal. Verify:

- the supplied name and the default `Stranger` path;
- Tab switching between sidebar and content;
- Up/Down navigation remaining within Home/About/Settings/Help;
- Enter opening details and `x` closing them;
- changing selection closing an open detail panel;
- Escape and `q` closing details first, then exiting on the next press.

If adding a test framework, add a workspace test script and use colocated `*.test.ts`/`*.test.tsx` files or a dedicated `tests/` directory. Tests should cover observable keyboard and rendering behavior rather than implementation details.
