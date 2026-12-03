import { CompiledQuery, type Kysely } from "kysely"
import { TandemStorageConflictError } from "./TandemBackendStorage.js"
import type {
	TandemServerSqlStorageArgs,
	TandemSqlExecution,
	TandemSqlRow,
	TandemSqlStatement,
} from "./TandemServerSqlStorage.js"

/**
 * Error codes for a transaction the database aborted because a concurrent one
 * wrote the same data. A unique violation counts: two transactions inserting
 * the same new row both pass their snapshot's existence check.
 */
const conflictCodes = {
	// serialization_failure, deadlock_detected, unique_violation
	postgres: new Set(["40001", "40P01", "23505"]),
	// InnoDB aborts the loser of a lock cycle; inserts race like Postgres's.
	mysql: new Set(["ER_LOCK_DEADLOCK", "ER_DUP_ENTRY"]),
}

function isConflict(dialect: "postgres" | "mysql", error: unknown) {
	const seen = new Set<unknown>()
	for (let current = error; current instanceof Error; current = current.cause) {
		if (seen.has(current)) return false
		seen.add(current)
		const code = (current as { code?: unknown }).code
		if (typeof code === "string" && conflictCodes[dialect].has(code))
			return true
	}
	return false
}

function execution(database: Kysely<unknown>): TandemSqlExecution {
	const run = (
		executor: Kysely<unknown>,
		{ sql, parameters }: TandemSqlStatement,
	) =>
		executor.executeQuery<TandemSqlRow>(CompiledQuery.raw(sql, [...parameters]))
	return {
		query: async (statement) => (await run(database, statement)).rows,
		commit: async (statements) => {
			if (database.isTransaction) {
				for (const statement of statements) await run(database, statement)
				return
			}
			await database.transaction().execute(async (transaction) => {
				for (const statement of statements) await run(transaction, statement)
			})
		},
	}
}

export function kyselyToTandemSqlExecution(
	database: Kysely<unknown>,
	dialect: "postgres" | "mysql",
): Pick<TandemServerSqlStorageArgs<never>, "query" | "commit" | "transaction"> {
	return {
		...execution(database),
		transaction: (fn, { readOnly }) =>
			database
				.transaction()
				// Postgres's repeatable read aborts the second writer of a row.
				// InnoDB's does not, so MySQL writes need serializable; its
				// repeatable read still gives reads one snapshot.
				.setIsolationLevel(
					dialect === "mysql" && !readOnly ? "serializable" : "repeatable read",
				)
				.setAccessMode(readOnly ? "read only" : "read write")
				.execute((transaction) => fn(execution(transaction)))
				.catch((cause: unknown) => {
					throw isConflict(dialect, cause)
						? new TandemStorageConflictError({ cause })
						: cause
				}),
	}
}
