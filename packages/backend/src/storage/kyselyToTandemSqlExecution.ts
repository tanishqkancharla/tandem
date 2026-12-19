import { CompiledQuery, type Kysely } from "kysely"
import { TandemStorageConflictError } from "@tanishqkancharla/tandem-core"
import type {
	TandemSqlStorageArgs,
	TandemSqlExecution,
	TandemSqlRow,
	TandemSqlStatement,
} from "./TandemSqlStorage.js"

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

function classifyConflict(dialect: "postgres" | "mysql", cause: unknown) {
	return isConflict(dialect, cause)
		? new TandemStorageConflictError({ cause })
		: cause
}

function execution(
	database: Kysely<unknown>,
	dialect: "postgres" | "mysql",
): TandemSqlExecution {
	const run = (
		executor: Kysely<unknown>,
		{ sql, parameters }: TandemSqlStatement,
	) =>
		executor
			.executeQuery<TandemSqlRow>(CompiledQuery.raw(sql, [...parameters]))
			.catch((cause: unknown) => {
				throw classifyConflict(dialect, cause)
			})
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
): Pick<TandemSqlStorageArgs<never>, "query" | "commit" | "transaction"> {
	return {
		...execution(database, dialect),
		transaction: (fn, { readOnly }) => {
			let callbackThrew = false
			let callbackError: unknown
			return (
				database
					.transaction()
					// Postgres's repeatable read aborts the second writer of a row.
					// InnoDB's does not, so MySQL writes need serializable; its
					// repeatable read still gives reads one snapshot.
					.setIsolationLevel(
						dialect === "mysql" && !readOnly
							? "serializable"
							: "repeatable read",
					)
					.setAccessMode(readOnly ? "read only" : "read write")
					.execute((transaction) =>
						Promise.resolve()
							.then(() => fn(execution(transaction, dialect)))
							.catch((error: unknown) => {
								callbackThrew = true
								callbackError = error
								throw error
							}),
					)
					.catch((cause: unknown) => {
						// Statement conflicts are already classified at run(); only classify
						// database-level failures (such as BEGIN or COMMIT), never app throws.
						if (callbackThrew && cause === callbackError) throw cause
						throw classifyConflict(dialect, cause)
					})
			)
		},
	}
}
