# Phase 1: Durable client acks ✅

## Problem

A client can push the same mutation twice: when a response is lost, it retries. The server skips a mutation whose ID it has already acknowledged, so a retry is harmless. On SQL storage, though, [[packages/server/src/storage/TandemServerSqlStorage.ts#TandemServerSqlStorage]] keeps those acknowledgements in memory (an `InMemoryTupleStorage`) while the records go to SQL. After a restart, the server has the records but has forgotten the acknowledgements, so a retry applies the mutation again. For a counter or a text append, the user sees the effect twice. The adapter's own comment says so: "this adapter does not yet support restart-safe retries."

This is a bug today, but rare, because servers seldom restart. It becomes routine in [Phase 4](04-phase-4-stateless-backend.md), where every request may run on a fresh instance with empty memory. A stateless backend on SQL storage double-applies retries unless this phase lands first.

## Change

Store acknowledgements in a `tandem_clients` table, written in the same SQL batch as the records, so a commit stores both or neither.

```services diff [Retry after server restart on SQL storage]
 service Client "TandemClient" [[packages/core/src/TandemClient.ts#TandemClient]]
   state outbox = [mutation 5: increment]
 service Server "TandemServer + SqlStorage" [[packages/server/src/storage/TandemServerSqlStorage.ts#TandemServerSqlStorage]]
   state memoryAcks = empty
 service DB "SQL database"
   state counter = 3
+  state tandem_clients = alice: 4

 start "Client retries mutation 5 after the server restarts"
   > Storing client acks in the same SQL commit batch makes retries idempotent across restarts.

 step "Mutation 5 commits, then the response is lost and the server restarts"
   Client -> Server: push(alice, [5])
-  Server -> DB: commit([update counter = 4])
-  Server.memoryAcks = alice: 5
+  Server -> DB: commit([update counter = 4, upsert tandem_clients(alice, 5)])
+  DB.tandem_clients = alice: 5
   DB.counter = 4
   Server.memoryAcks = empty (restarted)

 step "Client reconnects and retries mutation 5"
   Client -> Server: push(alice, [5])
-  Server.memoryAcks = 0 (lost on restart)
-  Server -> DB: commit([update counter = 5])
-  DB.counter = 5 (applied twice!)
+  Server -> DB: select last_mutation_id from tandem_clients where client_id = alice
+  DB -> Server: 5 (already applied, skip)
+  Server -> Client: { ok: true }
```

## Storage and migration changes

`tandem_clients` became one more mapped table ([[3ac1548:packages/server/src/storage/TandemServerSqlStorage.ts#L122-L154]]). Records and acks now share one list of key prefixes and tables, so scan and commit have one code path, and the in-memory ack store is gone.

```callstack diff [TandemServerSqlStorage.commit and scan]
 TandemServerSqlStorage.commit(writes) [[3ac1548:packages/server/src/storage/TandemServerSqlStorage.ts#L198-L207]]
-├── statements = record statements only
+├── statements = update-then-insert for each key, records and ["client"] alike
 ├── await commitSql(statements) # one atomic batch
-└── this.clients.commit(client writes) # in-memory only
+└── on failure: name any missing Tandem migration

 TandemServerSqlStorage.scan(args) [[3ac1548:packages/server/src/storage/TandemServerSqlStorage.ts#L159-L196]]
-├── memory = new InMemoryTupleStorage(this.clients.scan())
+├── for each table whose prefix the scan allows, including tandem_clients
+│   └── decode Number(row.last_mutation_id) # pg returns bigint as a string
 └── apply tuple bounds, order, and limit in memory
```

```sql [Migration 0001_clients (compiled per dialect)]
create table if not exists tandem_migrations (name varchar(255) primary key);
create table if not exists tandem_clients (
  client_id        varchar(255) primary key,
  last_mutation_id bigint not null,
  updated_at       bigint not null
);
insert into tandem_migrations (name) select '0001_clients'
  where not exists (select 1 from tandem_migrations where name = '0001_clients');
```

This is the first migration in [Tandem's tables](07-tandems-tables.md) ([[3ac1548:packages/server/src/storage/tandemMigrations.ts#L59-L74]]), which covers how apps install it and how later phases add tables.

## Phase goals

1. **Install the table.** Developers run `storage.migrate()` from a deploy script, or copy `tandemMigrations(dialect)` into Drizzle, Prisma, or D1 `schema.sql` ([Tandem's tables](07-tandems-tables.md)):

```ts [Install Tandem's tables]
import { tandemMigrations } from "@tanishqkancharla/tandem-server/sql"

await storage.migrate() // any SQL adapter

// Any other migration tool (postgres | sqlite | mysql)
const migrations = tandemMigrations("postgres")
```

2. **Restart-safe retries.** Pushing a mutation, restarting `TandemServer` over the same SQLite/D1, PGlite/Postgres, or MySQL database, and retrying the same mutation applies it once and returns `{ ok: true }`.
3. **Mutation-gap detection after restart.** Pushing mutation `7` after a restart when `tandem_clients` holds `5` returns `{ error: "mutation-gap", expectedMutationId: 6, receivedMutationId: 7 }`.
4. **Verification.** Extend [[packages/server/test/TandemServerSqlStorage.spec.ts]] with restart-and-retry tests across SQLite, PGlite, and MySQL; update [[examples/cloudflare/apps/server/schema.sql]]; extend [[dst/sql.spec.ts]] to restart the server mid-run and assert zero repeated mutator effects.

## Result

Committed locally in `3ac1548`, not pushed. `TandemServerSqlStorage` now treats `tandem_clients` as one more mapped table, so acks go through the same scan and update-then-insert code as records, in the same SQL batch. The in-memory ack store is gone. Apps install the table with `storage.migrate()` or `tandemMigrations(dialect)`.

| Check | Before | After |
| --- | --- | --- |
| Retry mutation 1 after a restart, SQLite (D1) and PGlite | Overwrote a later edit with "First" | Skipped; later edit kept |
| Push 3 after a restart when 1 is acked | Not reached | `mutation-gap`, expected 2 |
| `dst/sql.spec.ts`, 5 seeds, storage reopened every 5 commits | 5 of 5 failed (`mutation-gap`, expected 1) | 5 of 5 pass |
| Same DST, 40 more seeds | not run | 40 of 40 pass |
| Cloudflare e2e without `tandem_clients` in `schema.sql` | not run | Fails, so the example really writes the table |
| Copy `tandemMigrations(dialect)`, then `migrate()` twice | not run | One history row; push succeeds |
| Commit with Tandem's tables dropped | "could not commit rows" | Error names `0001_clients` |

MySQL and the Postgres driver tests skip here because the orb has no `TANDEM_MYSQL_URL` or `TANDEM_POSTGRES_URL`.

## Commit summary

`3ac1548` Store SQL client acks in the database, with Tandem's own migrations

1. **Acks in SQL.** `TandemServerSqlStorage` writes `tandem_clients` in the same batch as records and reads it back on scan. The in-memory `InMemoryTupleStorage` for acks is removed.
2. **Tandem's migrator.** New [[3ac1548:packages/server/src/storage/tandemMigrations.ts]] holds an append-only list of migrations compiled per dialect. `storage.migrate()` ([[3ac1548:packages/server/src/storage/TandemServerSqlStorage.ts#L213-L234]]) runs the missing ones; `tandemMigrations(dialect)` returns plain SQL to copy. Both record names in `tandem_migrations`.
3. **Clear failures.** A failed statement checks `tandem_migrations` and throws `SQL storage is missing Tandem migrations 0001_clients; ...` when one is missing. If that read fails too, as during an outage, the original error stands ([[3ac1548:packages/server/src/storage/TandemServerSqlStorage.ts#L252-L267]]). The first build's `tandemMigrations.kysely()` and `.statements()` never shipped.
4. **Tests.** Restart-and-retry, copy-then-migrate, missing-migration, and outage tests in [[3ac1548:packages/server/test/TandemServerSqlStorage.spec.ts#L300-L429]]. The SQL DST reopens storage every five commits through `RestartingSqlStorage` ([[3ac1548:dst/sql.spec.ts#L54-L81]]).
5. **Example and docs.** The Cloudflare `schema.sql` is the `tandemMigrations("sqlite")` output, and its e2e test runs every statement in the file. Nine docs pages drop "acks live in memory" and point to [Tandem's tables](07-tandems-tables.md) in `docs/sql.md`.

```changes
3ac1548
packages/server/src/storage/TandemServerSqlStorage.ts
packages/server/src/storage/tandemMigrations.ts
packages/server/src/sql.ts
packages/server/test/TandemServerSqlStorage.spec.ts
dst/sql.spec.ts
examples/cloudflare/apps/server/schema.sql
docs/sql.md
packages/server/test/TandemServerSqlDrivers.spec.ts
examples/cloudflare/apps/server/test/Sync.e2e.spec.ts
docs/storage/d1.md
docs/storage/postgresql.md
docs/storage/mysql.md
docs/storage/custom.md
docs/cloudflare.md
docs/existing-api-server.md
docs/server.md
docs/migrations.md
```
