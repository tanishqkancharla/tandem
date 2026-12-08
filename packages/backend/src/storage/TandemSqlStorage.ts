import type {
	AnyCollectionSchema,
	AnySchema,
	CollectionName,
	RuntimeSchemaDefinition,
	TandemStorageApi,
	TandemStorageReadWrite,
	TandemStorageTransactionOptions,
} from "@tanishqkancharla/tandem-core"
import { TandemStorageConflictError } from "@tanishqkancharla/tandem-core"
import { collectionIdToTuple } from "@tanishqkancharla/tandem-core/internal"
import * as errore from "errore"
import { sql, type Kysely } from "kysely"
import { InMemoryTupleStorage } from "tuple-database"
import type {
	KeyValuePair,
	ScanStorageArgs,
	Tuple,
	WriteOps,
} from "tuple-database"
import { getPrefixContainingBounds } from "tuple-database/helpers/sortedTupleArray.js"
import type {
	TandemClientAckTuple,
	TandemStorageTuple,
} from "./TandemStorageTuple.js"
import {
	appliedMigrationsQuery,
	sqlCompiler,
	tandemMigrations,
	type TandemSqlDialect,
	type TandemSqlStatement,
} from "./tandemMigrations.js"

export type { TandemSqlDialect, TandemSqlStatement }

export type TandemSqlRow = Record<string, unknown>

type IdColumns<Id> = Id extends readonly [unknown, ...unknown[]]
	? { readonly [Index in keyof Id]: string }
	: readonly [string]

export type TandemSqlTable<Record extends AnyCollectionSchema> = {
	table: string
	/** Primary-key columns in the same order as the record's ID parts. */
	idColumns: IdColumns<Record["id"]>
	/** Encode mapped columns. ID columns are supplied from the record key. */
	encode: (record: Record) => TandemSqlRow
	/** Decode a SQL row, including its scalar or compound ID. */
	decode: (row: TandemSqlRow) => Record
}

type TandemSqlTables<Schema extends AnySchema> = {
	[C in CollectionName<Schema>]: TandemSqlTable<Schema[C]>
}

type TandemSqlRuntimeTable<Schema extends AnySchema> = Omit<
	TandemSqlTable<Schema[CollectionName<Schema>]>,
	"idColumns"
> & { idColumns: readonly string[] }

/** A SQL table holding the tuples under one key prefix. */
type TandemSqlSpace = {
	prefix: readonly string[]
	table: string
	/** Columns for the key parts after the prefix, in order. */
	idColumns: readonly string[]
	encode: (value: unknown) => TandemSqlRow
	decode: (row: TandemSqlRow) => KeyValuePair
}

export type TandemSqlExecution = {
	query: (statement: TandemSqlStatement) => Promise<TandemSqlRow[]>
	/** Execute all statements atomically, or reject without committing any. */
	commit: (statements: readonly TandemSqlStatement[]) => Promise<void>
}

export type TandemSqlStorageArgs<Schema extends AnySchema> =
	TandemSqlExecution & {
		dialect: TandemSqlDialect
		/**
		 * Runs fn in one interactive transaction at snapshot isolation or
		 * stronger, where commit runs its statements without a transaction of
		 * its own. Reject with TandemStorageConflictError when the database
		 * aborts it for a concurrent write. Without it, writers must go through
		 * one TandemBackend.
		 */
		transaction?: <T>(
			fn: (execution: TandemSqlExecution) => Promise<T>,
			options: TandemStorageTransactionOptions,
		) => Promise<T>
	} & (
			| {
					schema: RuntimeSchemaDefinition<Schema>
					tables?: Partial<TandemSqlTables<Schema>>
			  }
			| { tables: TandemSqlTables<Schema>; schema?: never }
		)

class TandemSqlStorageError extends errore.createTaggedError({
	name: "TandemSqlStorageError",
	message: "SQL storage could not $operation",
}) {}

class TandemSqlSchemaError extends errore.createTaggedError({
	name: "TandemSqlSchemaError",
	message:
		"SQL storage is missing Tandem migrations $missing; run storage.migrate() or apply tandemMigrations(dialect)",
}) {}

/**
 * Maps application records onto existing SQL tables, and stores each client's
 * last applied mutation in tandem_clients within the same commit, so retries
 * stay safe across restarts. Install Tandem's tables with migrate() or
 * tandemMigrations(dialect). The host owns the database connection. Without
 * a transaction callback, writers must go through one TandemBackend. close()
 * never closes the host's database.
 */
export class TandemSqlStorage<
	Schema extends AnySchema,
> implements TandemStorageApi<TandemStorageTuple<Schema>> {
	private readonly dialect: TandemSqlDialect
	private readonly compiler: Kysely<unknown>
	private readonly spaces: TandemSqlSpace[]
	private readonly query: TandemSqlExecution["query"]
	private readonly commitSql: TandemSqlExecution["commit"]
	readonly transaction?: <T>(
		fn: (tx: TandemStorageReadWrite<TandemStorageTuple<Schema>>) => Promise<T>,
		options: TandemStorageTransactionOptions,
	) => Promise<T>

	constructor(args: TandemSqlStorageArgs<Schema>) {
		this.dialect = args.dialect
		this.compiler = sqlCompiler(args.dialect)
		// Erase only the collection-specific parameter type while enumerating the
		// mapping; the public constructor checks each collection independently.
		const tables = args.schema
			? tablesFromSchema({
					schema: args.schema,
					dialect: args.dialect,
					overrides: args.tables,
				})
			: args.tables
		if (tables instanceof Error) throw tables
		this.spaces = [
			...(
				Object.entries(tables) as Array<
					[CollectionName<Schema>, TandemSqlRuntimeTable<Schema>]
				>
			).map(([collection, table]) => ({
				prefix: ["record", collection],
				table: table.table,
				idColumns: table.idColumns,
				encode: (value: unknown) =>
					table.encode(value as Schema[CollectionName<Schema>]),
				decode: (row: TandemSqlRow) => {
					const value = table.decode(row)
					const id = collectionIdToTuple(value.id)
					return { key: ["record", collection, ...id], value }
				},
			})),
			{
				prefix: ["client"],
				table: "tandem_clients",
				idColumns: ["client_id"],
				encode: (value) => ({
					last_mutation_id: (value as TandemClientAckTuple["value"])
						.lastMutationId,
					updated_at: Date.now(),
				}),
				// Postgres returns bigint columns as strings.
				decode: (row) => ({
					key: ["client", row.client_id as string],
					value: { lastMutationId: Number(row.last_mutation_id) },
				}),
			},
		]
		this.query = args.query
		this.commitSql = args.commit
		const transaction = args.transaction
		if (transaction)
			this.transaction = (fn, options) =>
				transaction((execution) => {
					// The transaction holds a connection, so a failure inside it
					// cannot read migrations from the pool without risking a wait
					// for itself; check them after it rolls back.
					const fail = (operation: string, cause: unknown) =>
						Promise.resolve(new TandemSqlStorageError({ operation, cause }))
					return fn({
						scan: (scanArgs = {}) => this.scanWith(execution, scanArgs, fail),
						commit: (writes) => this.commitWith(execution, writes, fail),
					})
				}, options).catch(async (cause: unknown) => {
					if (
						!(cause instanceof Error) ||
						errore.findCause(cause, TandemStorageConflictError) ||
						!errore.findCause(cause, TandemSqlStorageError)
					)
						throw cause
					const failure = await this.failure("run a transaction", cause)
					throw failure instanceof TandemSqlSchemaError ? failure : cause
				})
	}

	scan(args: ScanStorageArgs = {}): Promise<TandemStorageTuple<Schema>[]> {
		return this.scanWith({ query: this.query }, args, (operation, cause) =>
			this.failure(operation, cause),
		)
	}

	commit(writes: WriteOps<TandemStorageTuple<Schema>>): Promise<void> {
		return this.commitWith(
			{ commit: this.commitSql },
			writes,
			(operation, cause) => this.failure(operation, cause),
		)
	}

	private async scanWith(
		execution: Pick<TandemSqlExecution, "query">,
		args: ScanStorageArgs,
		fail: (operation: string, cause: unknown) => Promise<Error>,
	): Promise<TandemStorageTuple<Schema>[]> {
		const prefix = getPrefixContainingBounds(args)
		const memory = new InMemoryTupleStorage()
		for (const space of this.spaces) {
			if (
				space.prefix.some(
					(part, index) => index < prefix.length && prefix[index] !== part,
				)
			)
				continue
			const parts = prefix.slice(space.prefix.length)
			if (parts.length > space.idColumns.length) continue
			const conditions = parts.map(
				(part, index) => sql`${sql.id(space.idColumns[index])} = ${part}`,
			)
			const where = conditions.length
				? sql`where ${sql.join(conditions, sql` and `)}`
				: sql``
			const statement =
				sql`select * from ${sql.id(space.table)} ${where}`.compile(
					this.compiler,
				)
			const rows = await execution
				.query(statement)
				.catch((cause) => fail("read rows", cause))
			if (rows instanceof Error) throw rows
			const decoded = errore.try({
				try: () => rows.map(space.decode),
				catch: (cause) =>
					new TandemSqlStorageError({ operation: "decode rows", cause }),
			})
			if (decoded instanceof Error) throw decoded
			memory.commit({ set: decoded })
		}
		// SQL collations need not match tuple ordering. Apply the exact bounds,
		// ordering and global limit after decoding, without retaining any data.
		return memory.scan(args) as TandemStorageTuple<Schema>[]
	}

	private async commitWith(
		execution: Pick<TandemSqlExecution, "commit">,
		writes: WriteOps<TandemStorageTuple<Schema>>,
		fail: (operation: string, cause: unknown) => Promise<Error>,
	): Promise<void> {
		const statements = this.statements(writes)
		if (statements instanceof Error) throw statements
		if (statements.length) {
			const committed = await execution
				.commit(statements)
				.catch((cause) => fail("commit rows", cause))
			if (committed instanceof Error) throw committed
		}
	}

	/**
	 * Runs the Tandem migrations this database lacks, recording each in
	 * tandem_migrations. Run it as a deploy step rather than on every start.
	 */
	async migrate(): Promise<void> {
		const migrations = tandemMigrations(this.dialect)
		// Every migration's first statement creates the history table.
		const history = await this.commitSql([migrations[0].statements[0]]).catch(
			(cause) =>
				new TandemSqlStorageError({
					operation: "create tandem_migrations",
					cause,
				}),
		)
		if (history instanceof Error) throw history
		const applied = await this.appliedMigrations()
		if (applied instanceof Error) throw applied
		for (const { name, statements } of migrations) {
			if (applied.has(name)) continue
			const migrated = await this.commitSql(statements).catch(
				(cause) =>
					new TandemSqlStorageError({ operation: `migrate ${name}`, cause }),
			)
			if (migrated instanceof Error) throw migrated
		}
	}

	close(): Promise<void> {
		return this.compiler.destroy()
	}

	private async appliedMigrations() {
		const rows = await this.query(appliedMigrationsQuery).catch(
			(cause) =>
				new TandemSqlStorageError({
					operation: "read tandem_migrations",
					cause,
				}),
		)
		if (rows instanceof Error) return rows
		return new Set(rows.map((row) => row.name))
	}

	/**
	 * Names missing Tandem migrations when they explain a failed statement. A
	 * failed history read, as when the database is down, says nothing about
	 * migrations, so the original failure stands.
	 */
	private async failure(operation: string, cause: unknown) {
		const applied = await this.appliedMigrations()
		if (applied instanceof Error)
			return new TandemSqlStorageError({ operation, cause })
		const missing = tandemMigrations(this.dialect)
			.map(({ name }) => name)
			.filter((name) => !applied.has(name))
		if (missing.length)
			return new TandemSqlSchemaError({ missing: missing.join(", "), cause })
		return new TandemSqlStorageError({ operation, cause })
	}

	private statements(writes: WriteOps<TandemStorageTuple<Schema>>) {
		const statements: TandemSqlStatement[] = []
		for (const key of writes.remove ?? []) {
			const space = this.space(key)
			if (space instanceof Error) return space
			const id = key.slice(space.prefix.length)
			const conditions = space.idColumns.map(
				(column, index) => sql`${sql.id(column)} = ${id[index]}`,
			)
			statements.push(
				sql`delete from ${sql.id(space.table)} where ${sql.join(conditions, sql` and `)}`.compile(
					this.compiler,
				),
			)
		}
		for (const { key, value } of writes.set ?? []) {
			const space = this.space(key)
			if (space instanceof Error) return space
			const encoded = errore.try({
				try: () => space.encode(value),
				catch: (cause) =>
					new TandemSqlStorageError({ operation: "encode a record", cause }),
			})
			if (encoded instanceof Error) return encoded
			const id = key.slice(space.prefix.length)
			const columns = {
				...encoded,
				...Object.fromEntries(
					space.idColumns.map((column, index) => [column, id[index]]),
				),
			}
			const entries = Object.entries(columns)
			const fields = entries.filter(
				([column]) => !space.idColumns.includes(column),
			)
			const insert = sql`insert into ${sql.id(space.table)} (${sql.join(entries.map(([column]) => sql.id(column)))})`
			const values = sql.join(entries.map(([, value]) => sql.val(value)))
			// Update by primary key first: an INSERT ... ON CONFLICT can reject
			// existing rows whose required, app-owned columns are not mapped.
			const where = sql.join(
				space.idColumns.map(
					(column) => sql`${sql.id(column)} = ${columns[column]}`,
				),
				sql` and `,
			)
			if (fields.length)
				statements.push(
					sql`update ${sql.id(space.table)} set ${sql.join(fields.map(([column, value]) => sql`${sql.id(column)} = ${value}`))} where ${where}`.compile(
						this.compiler,
					),
				)
			statements.push(
				sql`${insert} select ${values} where not exists (select 1 from ${sql.id(space.table)} where ${where})`.compile(
					this.compiler,
				),
			)
		}
		return statements
	}

	private space(key: Tuple) {
		const space = this.spaces.find(({ prefix }) =>
			prefix.every((part, index) => key[index] === part),
		)
		if (!space)
			return new TandemSqlStorageError({
				operation: `find the table for ${JSON.stringify(key.slice(0, 2))}`,
			})
		return space
	}
}

function tablesFromSchema<Schema extends AnySchema>(args: {
	schema: RuntimeSchemaDefinition<Schema>
	dialect: TandemSqlDialect
	overrides?: Partial<TandemSqlTables<Schema>>
}) {
	const tables: Record<string, TandemSqlRuntimeTable<Schema>> = {}
	for (const [name, collection] of Object.entries(args.schema.collections)) {
		const override = args.overrides?.[name as CollectionName<Schema>]
		if (override) {
			tables[name] = override
			continue
		}
		const shape = collection.shape
		if (!shape || !["id", "string", "number"].includes(shape.id?.type))
			return new TandemSqlStorageError({
				operation: `map collection "${name}": use collection({ id: t.id(), ... }) with scalar fields, or supply an explicit table mapping`,
			})
		const fields = Object.entries(shape)
		if (
			fields.some(
				([, field]) =>
					!["id", "string", "number", "boolean"].includes(field.type),
			)
		)
			return new TandemSqlStorageError({
				operation: `map unsupported fields in collection "${name}"`,
			})
		tables[name] = {
			table: name,
			idColumns: ["id"],
			encode: (record) =>
				Object.fromEntries(
					fields.map(([field, definition]) => {
						const value = record[field]
						return [
							field,
							definition.type === "boolean" && args.dialect !== "postgres"
								? Number(value)
								: value,
						]
					}),
				),
			decode: (row) =>
				Object.fromEntries(
					fields.map(([field, definition]) => {
						const value = row[field]
						const decoded =
							definition.type === "boolean" && (value === 0 || value === 1)
								? value === 1
								: value
						const expected =
							definition.type === "id" ? "string" : definition.type
						if (typeof decoded !== expected)
							throw new TandemSqlStorageError({
								operation: `decode "${name}.${field}": expected ${expected}`,
							})
						return [field, decoded]
					}),
				) as Schema[CollectionName<Schema>],
		}
	}
	return tables
}
