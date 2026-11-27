# Tandem's tables ✅

## Problem

Moving the backend's state out of memory means Tandem keeps tables of its own in the app's database: `tandem_clients` in [Phase 1](01-phase-1-durable-acks.md), `tandem_scopes` in [Phase 4](04-phase-4-stateless-backend.md), and maybe `tandem_client_views` [later](06-deferred.md#persist-views). Each release can add one. The app has to install them with whatever migration tool it uses, Tandem has to know whether they are there, and a rolling deploy must not break while old and new code share one database.

Without a plan, each phase would invent its own setup step, and a missing table would show up only as "SQL storage could not commit rows" on the first push.

## Change

Tandem keeps an ordered list of migrations in code and records which ones a database has in `tandem_migrations`, the way Drizzle records its own in `__drizzle_migrations`. The differences come from Tandem being a library inside someone else's database: migrations are written by hand, compiled for SQLite/D1, Postgres, and MySQL, and run through the `query` and `commit` callbacks SQL storage already has, with no files on disk.

Built in `3ac1548` with [Phase 1](01-phase-1-durable-acks.md) ([[3ac1548:packages/server/src/storage/tandemMigrations.ts]]). Later phases append migrations.

```ts [Migrations in code]
// packages/server/src/storage/tandemMigrations.ts
const migrations = [
	{ name: "0001_clients", up: (db) => [db.schema.createTable("tandem_clients").ifNotExists() /* ... */] },
	// Phase 4 appends { name: "0002_scopes", ... }
]

// Each migration compiles to: create tandem_migrations if not exists,
// its own statements, then a record of its name (skipped if present).
```

## End-user API

Two ways to install the tables. Both write the same rows to `tandem_migrations`, so an app can switch between them.

```ts [Run the missing migrations from a deploy script]
import { TandemServerPostgresStorage } from "@tanishqkancharla/tandem-server/sql"

const storage = new TandemServerPostgresStorage({ schema, database: pool })
await storage.migrate()
await storage.close()
```

```ts [Or copy them into the app's migration tool]
import { tandemMigrations } from "@tanishqkancharla/tandem-server/sql"

tandemMigrations("postgres") // or "mysql", "sqlite" (D1)
// [{ name: "0001_clients",
//    statements: [{ sql: "create table if not exists ...", parameters: [] }, ...] }]
```

Every SQL adapter (D1, Postgres, MySQL, and `TandemServerSqlStorage`) has `migrate()`. Copied statements have no parameters, so they work as plain SQL files for Drizzle, Prisma, or Wrangler.

At runtime nothing changes. When a SQL statement fails, storage reads `tandem_migrations`, and if it lacks a migration the error names it:

```text
SQL storage is missing Tandem migrations 0001_clients; run storage.migrate() or apply tandemMigrations(dialect)
```

If that read fails too, as when the database is down or has no `tandem_migrations` table, the original error stands rather than blaming a migration. The check runs only after a failure, so a healthy request makes no extra query. That matters once every request builds fresh storage on a stateless backend.

## Rules for new migrations

1. **Append only.** Never edit or remove a shipped migration.
2. **Additive.** Add tables and columns; never drop or rename. Code that needs an older set keeps working against a newer database, so rolling deploys and rollbacks are safe, and the check only asks that every needed migration is present.
3. **Safe to run twice.** MySQL commits DDL on its own, outside the batch, so a failed run can leave part of a migration applied. `if not exists` and the guarded history insert let it run again.
4. **A deploy step, not startup.** Many serverless instances starting at once would race.

## Not covered

- **App tables.** The app still owns its own tables. Generating their DDL from the Tandem schema would make Tandem a full ORM, with renames and data migrations to manage.
- **Removing old client rows.** `tandem_clients` keeps one row per client forever. Deleting one would leave that client stuck on a mutation gap until a client-reset protocol exists.
- **FumaDB or Kysely's migrator.** Neither can put Tandem's writes in the app's own batch, and both add a dependency for one to three tables.

## Phase goals

1. `storage.migrate()` installs every missing migration once; a second run does nothing.
2. Copying `tandemMigrations(dialect)` into the database and then running `storage.migrate()` leaves one history row per migration.
3. A commit that needs a missing table fails with an error naming the migration.
4. Tests, DST, and the Cloudflare example install Tandem's tables only through these two paths.

## Commit summary

`3ac1548`, shared with [Phase 1](01-phase-1-durable-acks.md#commit-summary). Phase 1's change list covers every file; these carry the migrator.

```changes
3ac1548
packages/server/src/storage/tandemMigrations.ts
packages/server/src/storage/TandemServerSqlStorage.ts
packages/server/src/sql.ts
packages/server/test/TandemServerSqlStorage.spec.ts
docs/sql.md

ignore:
dst/sql.spec.ts
examples/cloudflare/apps/server/schema.sql
examples/cloudflare/apps/server/test/Sync.e2e.spec.ts
packages/server/test/TandemServerSqlDrivers.spec.ts
docs/storage/d1.md
docs/storage/postgresql.md
docs/storage/mysql.md
docs/storage/custom.md
docs/cloudflare.md
docs/existing-api-server.md
docs/server.md
docs/migrations.md
```
