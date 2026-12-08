# Custom storage adapters

Use a custom SQL mapping when your tables differ from Tandem's collection schema. Implement `TandemStorageApi` when your backend needs a different storage API.

## Custom SQL mappings

Use the lower-level `TandemSqlStorage` when your physical schema differs from the collection schema or your driver is not `pg`, `mysql2`, or D1:

```ts
import {
	TandemSqlStorage,
	type TandemSqlTable,
} from "@tanishqkancharla/tandem-server/sql"

type Task = { id: string; text: string; done: boolean }
const tasksTable: TandemSqlTable<Task> = {
	table: "app_tasks",
	idColumns: ["task_id"],
	encode: ({ text, done }) => ({ title: text, is_done: Number(done) }),
	decode: (row) => ({
		id: row.task_id as string,
		text: row.title as string,
		done: row.is_done === 1,
	}),
}

const storage = new TandemSqlStorage<{ tasks: Task }>({
	dialect: "sqlite",
	tables: { tasks: tasksTable },
	query: async ({ sql, parameters }) =>
		(
			await env.DB.prepare(sql)
				.bind(...parameters)
				.all()
		).results,
	commit: async (statements) => {
		await env.DB.batch(
			statements.map(({ sql, parameters }) =>
				env.DB.prepare(sql).bind(...parameters),
			),
		)
	},
})
```

Here `dialect` selects `sqlite`, `postgres`, or `mysql` syntax. `query` returns rows, and `commit` must execute every statement atomically or reject with the whole batch rolled back. An optional `transaction(fn, { readOnly })` lets several servers share the database: open an interactive transaction, call `fn` with `query` and `commit` that run inside it, and reject with `TandemStorageConflictError` when the database aborts it for a concurrent write. Pass parameters to the driver's binding API, never interpolate them into SQL strings. Kysely compiles the statements; these callbacks own execution.

`encode` returns mapped column values. `decode` returns a complete record, including its ID. For compound IDs, list primary-key columns in the same order as the ID parts. You can also pass `schema` and provide `tables` overrides only for collections that need custom mappings.

Internally, Tandem addresses records with tuple keys such as `["record", "tasks", "task-1"]`. The adapter translates those keys to the table and primary-key columns. It does not store key arrays or copy records into another table.

The built-in SQL adapter's [limitations](../sql.md#sql-limitations) apply to custom SQL mappings too. Custom mappings also need [Tandem's tables](../sql.md#tandems-tables).

## Other storage backends

`TandemServer` accepts a `TandemStorageApi<TandemStorageTuple<Schema>>` with these methods:

| Method                     | Contract                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scan(args?)`              | Read stored tuples within the tuple-database scan bounds.                                                                                                                                                                                                                                                                                                                  |
| `commit(writes)`           | Apply the whole write batch atomically, including record changes and mutation acknowledgements.                                                                                                                                                                                                                                                                            |
| `close()`                  | Release resources owned by the adapter.                                                                                                                                                                                                                                                                                                                                    |
| `transaction(fn, options)` | Only for storage that isolates concurrent writers: run `fn` in one interactive transaction at snapshot isolation or stronger, passing it `scan` and `commit` that use that transaction. Reject with `TandemStorageConflictError` when the database aborts it for a concurrent write; Tandem reruns the work. Do not emulate it: without it, run writes through one server. |

The tuple union includes application records and per-client mutation acknowledgements. Persist both if accepted mutations must not run again after a restart. Use the exported `TandemStorageTuple` and `TandemStorageApi` types from `@tanishqkancharla/tandem-server` rather than defining a second tuple format.

Client persistence uses a separate `TandemClientStorageApi`, including `clear()` and atomic durable writes. See [Client persistence](../client.md#persistence); a server adapter is not a client cache.
