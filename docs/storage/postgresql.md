# PostgreSQL

`TandemServerPostgresStorage` syncs collections with existing PostgreSQL tables through a `pg` pool. It uses the [shared SQL mapping](../sql.md#shared-sql-mapping) and atomic write batches.

The adapter is experimental. Read the [SQL limitations](../sql.md#sql-limitations) before choosing it, and install [Tandem's tables](../sql.md#tandems-tables).

## Connect a pool

Install the driver in your application:

```sh
pnpm add pg
```

Given the shared `tasks` schema from [Choosing storage](../sql.md#shared-sql-mapping), create a matching table with your migration tool:

```sql
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  done BOOLEAN NOT NULL DEFAULT FALSE
);
```

Pass a pool and the runtime schema to the adapter:

```ts
import pg from "pg"
import { TandemServer } from "@tanishqkancharla/tandem-server"
import { TandemServerPostgresStorage } from "@tanishqkancharla/tandem-server/sql"
import { schema } from "./schema"

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
const storage = new TandemServerPostgresStorage({ schema, database: pool })
const server = new TandemServer({ schema, relations: {}, storage })
```

The adapter uses Kysely's PostgreSQL driver for reads and transactions. Several servers can share the pool's database; see [SQL limitations](../sql.md#sql-limitations) for how concurrent mutations are isolated and retried. Booleans stay native PostgreSQL booleans. Choose column types that the driver returns as JavaScript strings, numbers, or booleans; other types need [custom mappings](custom.md#custom-sql-mappings).

Your application owns the pool. On shutdown, stop its consumers, call `server.close()`, then call `pool.end()`. Tandem does not create tables or run migrations.
