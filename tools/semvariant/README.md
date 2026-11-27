# Semvariant

Repository-local guidance CLI imported from [Halo](https://github.com/cashew-labs/halo/tree/7b9bf2ba6dc41dda8ff1772c03f6ec7db7084632/tools/semvariant). The implementation is unchanged apart from Tandem's name in the generated root heading and repository formatting. It runs on Node 24 with native TypeScript support; `pnpm install` installs its `errore` dependency.

## Use

Run from the repository root:

```sh
pnpm semvariant context packages/core/src/sync --full
pnpm semvariant context --staged
pnpm semvariant context --diff main
pnpm semvariant search checkpoint
pnpm semvariant show R0003 R0004
pnpm semvariant generate
pnpm semvariant:check
```

Rules live in `rules/RNNNN.md`. Their `guides` lists select existing directories; a rule applies there and below. Generated `AGENTS.md` files index rule titles and explain how to retrieve full bodies. `context` unions ancestor rules and deduplicates them. Selecting a directory does not select its descendants. Git selection includes deleted paths and both sides of renames; untracked files need explicit paths or staging.

Generation repairs drift and removes stale generator-owned guides. It refuses to overwrite authored guides. Retrieval also rejects drift. `check` validates rule structure and generated files, not semantic compliance with the rules. `pnpm semvariant:check` adds TypeScript, lint, and formatting checks and runs before `pnpm check-affected`.

Tandem's seven existing guides were migrated without changing their scopes. Existing skills remain in place. Turborepo's automatic guidance updates are disabled so they cannot change Semvariant's root projection; its documentation-reading guidance lives in R0001.
