import {
	DummyDriver,
	Kysely,
	MysqlAdapter,
	MysqlIntrospector,
	MysqlQueryCompiler,
	PostgresAdapter,
	PostgresIntrospector,
	PostgresQueryCompiler,
	SqliteAdapter,
	SqliteIntrospector,
	SqliteQueryCompiler,
	sql,
	type Compilable,
} from "kysely"

export type TandemSqlDialect = "sqlite" | "postgres" | "mysql"
export type TandemSqlStatement = {
	readonly sql: string
	readonly parameters: readonly unknown[]
}
export type TandemSqlMigration = {
	readonly name: string
	readonly statements: readonly TandemSqlStatement[]
}

const dialects = {
	sqlite: {
		createAdapter: () => new SqliteAdapter(),
		createQueryCompiler: () => new SqliteQueryCompiler(),
		createIntrospector: (db: Kysely<unknown>) => new SqliteIntrospector(db),
	},
	postgres: {
		createAdapter: () => new PostgresAdapter(),
		createQueryCompiler: () => new PostgresQueryCompiler(),
		createIntrospector: (db: Kysely<unknown>) => new PostgresIntrospector(db),
	},
	mysql: {
		createAdapter: () => new MysqlAdapter(),
		createQueryCompiler: () => new MysqlQueryCompiler(),
		createIntrospector: (db: Kysely<unknown>) => new MysqlIntrospector(db),
	},
}

/** Compiles SQL for a dialect without connecting to a database. */
export function sqlCompiler(dialect: TandemSqlDialect) {
	return new Kysely<unknown>({
		dialect: { ...dialects[dialect], createDriver: () => new DummyDriver() },
	})
}

/**
 * Tandem's tables, oldest first. Append new migrations; never edit or remove a
 * shipped one. Migrations only add tables and columns, so code that needs an
 * older set keeps working against a newer database. Every statement must be
 * safe to run twice: MySQL commits DDL on its own, so a failed run can leave
 * part of a migration applied.
 */
const migrations: ReadonlyArray<{
	name: string
	up: (db: Kysely<unknown>) => Compilable[]
}> = [
	{
		name: "0001_clients",
		up: (db) => [
			db.schema
				.createTable("tandem_clients")
				.ifNotExists()
				.addColumn("client_id", "varchar(255)", (column) => column.primaryKey())
				.addColumn("last_mutation_id", "bigint", (column) => column.notNull())
				.addColumn("updated_at", "bigint", (column) => column.notNull()),
		],
	},
]

function historyTable(db: Kysely<unknown>) {
	return db.schema
		.createTable("tandem_migrations")
		.ifNotExists()
		.addColumn("name", "varchar(255)", (column) => column.primaryKey())
}

/**
 * Every Tandem migration as SQL for one dialect, with the statement that
 * records it in tandem_migrations. Copy each into the app's migration tool
 * once, or let TandemServerSqlStorage.migrate() run the missing ones.
 */
export function tandemMigrations(
	dialect: TandemSqlDialect,
): TandemSqlMigration[] {
	const db = sqlCompiler(dialect)
	return migrations.map(({ name, up }) => ({
		name,
		statements: [
			historyTable(db).compile(),
			...up(db).map((query) => query.compile()),
			// Literal values keep each statement copyable into a SQL file.
			sql`insert into tandem_migrations (name) select ${sql.lit(name)} where not exists (select 1 from tandem_migrations where name = ${sql.lit(name)})`.compile(
				db,
			),
		].map(({ sql, parameters }) => ({ sql, parameters })),
	}))
}

/** The SQL that lists applied migrations; it fails before the first one. */
export const appliedMigrationsQuery: TandemSqlStatement = {
	sql: "select name from tandem_migrations",
	parameters: [],
}
