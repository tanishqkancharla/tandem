# Choosing storage

Tandem separates the server's source of truth from the client's local cache. Choose a server adapter below; browser clients can independently persist their local replica to IndexedDB through [client storage](client.md#persistence).

| Server adapter                       | Stores records in           | Use it for                                   |
| ------------------------------------ | --------------------------- | -------------------------------------------- |
| [PostgreSQL](storage/postgresql.md)  | Existing PostgreSQL tables  | Applications using a `pg` pool               |
| [MySQL](storage/mysql.md)            | Existing MySQL tables       | Applications using a `mysql2` pool           |
| [Cloudflare D1](storage/d1.md)       | Existing D1 tables          | Workers with a D1 binding                    |
| [JSON file](storage/json-file.md)    | A local JSON file           | Development and examples                     |
| [Custom adapters](storage/custom.md) | Your storage or SQL mapping | Other databases, table names, or value types |

For a full Cloudflare deployment with D1 storage and a Durable Object hosting the server, follow [Deploy on Cloudflare](cloudflare.md).

## Shared SQL mapping

The PostgreSQL, MySQL, and D1 adapters take the same runtime schema used by clients:

```ts
import { collection, defineSchema, t } from "@tanishqkancharla/tandem-core"

export const schema = defineSchema({
	tasks: collection({ id: t.id(), text: t.string(), done: t.boolean() }),
})
```

Collection names match table names, field names match column names, and each table has an `id` primary key. The built-in mapping supports scalar string or number IDs and the builder's string, number, and boolean fields. The adapters take no per-collection overrides: if any collection lacks a field shape, such as `collection<Task>({ fields: [...] })`, or uses another field type, the constructor throws. For such schemas, use `TandemServerSqlStorage` with your own `query` and `commit` callbacks and an [explicit mapping](storage/custom.md#custom-sql-mappings).

Only mapped fields enter Tandem records or get updated. Other columns stay under application control; new rows still need values or database defaults for required unmapped columns. Tandem does not create or alter your tables, or add sync columns to them. See [Schema changes and client compatibility](migrations.md).

The adapters convert booleans to `0`/`1` for D1 and MySQL and use native booleans for PostgreSQL. Dates, JSON, nullable fields, decimals returned as strings, and compound IDs need custom mappings. The constructor checks only the schema: a mapped column that returns `NULL` or a decimal string fails every scan of its table. The application owns its database handle; `server.close()` does not close a borrowed pool or binding.

## Tandem's tables

The adapters also need tables of Tandem's own. `tandem_clients` holds the last mutation the server applied for each client. The server writes it in the same transaction as the records that mutation changed, so a client that retries a push after a server restart has it applied once. `tandem_migrations` records which of Tandem's migrations the database has.

Install them before the server starts, in one of two ways. Both record each migration in `tandem_migrations`, so you can switch between them.

Run the missing migrations from a deploy script, not on every server start:

```ts
import { TandemServerPostgresStorage } from "@tanishqkancharla/tandem-server/sql"

const storage = new TandemServerPostgresStorage({ schema, database: pool })
await storage.migrate()
await storage.close()
```

Every SQL adapter has `migrate()`, and it uses the database handle you already pass.

Or copy them into your own migration tool, such as Drizzle, Prisma, or Wrangler. `tandemMigrations(dialect)` returns each migration's name and plain SQL statements, where `dialect` is `"postgres"`, `"mysql"`, or `"sqlite"` (for D1):

```ts
import { tandemMigrations } from "@tanishqkancharla/tandem-server/sql"

tandemMigrations("sqlite")
// [{ name: "0001_clients", statements: [{ sql: "create table if not exists ...", parameters: [] }, ...] }]
```

Copy each migration into a migration file once. A Tandem release that adds tables adds a migration to the end of the list; copy only the new ones. Tandem's migrations only add tables and columns, so older code keeps working against a newer database, and each statement can run twice safely.

If a statement fails and `tandem_migrations` lacks a migration this release needs, the storage error names it, such as `SQL storage is missing Tandem migrations 0001_clients`. Other failures, such as a lost connection or a database with no `tandem_migrations` table, keep their own error.

## SQL limitations

These adapters are experimental.

With PostgreSQL or MySQL, any number of servers can share one database, such as serverless functions that each build a `TandemBackend` per request. Each pushed or server-named mutation runs in its own transaction: PostgreSQL `REPEATABLE READ`, and MySQL `SERIALIZABLE`, because InnoDB's `REPEATABLE READ` does not abort conflicting updates. When two transactions write the same row, the database aborts one and Tandem reruns that mutation on fresh data, up to 10 times; a mutator therefore must not have effects outside its transaction, and `afterCommit` runs once, after the commit that succeeds. Each pull reads its acknowledgement and records from one snapshot. Two mutators that each read one record and write the other ("write skew") can both commit. Many writers to one row cost retries; a push that still conflicts after 10 attempts returns `unavailable`, and the client retries it. Raw transactions from `server.transact()` are not isolated across servers, so use a named mutator for server code that reads before it writes. Pokes reach only event streams connected to the server that committed; other clients catch up on their fallback pull.

D1 cannot hold a transaction open while a mutator reads, so run D1 writes through one `TandemServer`, including backend jobs. Direct SQL updates appear on the next pull, but the adapters do not notify connected clients about them. They also do not install row policies or pass authenticated user context to the database; enforce [permissions](permissions.md) in your app.

Scans read current rows. Shared ID prefixes become SQL equality constraints; remaining bounds, sorting, limits, filters, and relation queries run in memory through Tandem's query engine. General SQL predicate and join pushdown is not supported.

Use primary keys whose equality matches record identity. Avoid case-insensitive collations when differently cased IDs are distinct. Database constraints still apply. Write batches remove records before setting records and do not sort writes by foreign-key dependency.
