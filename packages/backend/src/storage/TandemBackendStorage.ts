import type {
	AnySchema,
	ClientId,
	MutationId,
	SchemaToTupleSchema,
} from "@tanishqkancharla/tandem-core"
import * as errore from "errore"
import type { ScanStorageArgs, WriteOps } from "tuple-database"

export type TandemClientTuple = {
	key: ["client", ClientId]
	value: { lastMutationId: MutationId }
}

export type TandemTuple<Schema extends AnySchema> =
	| SchemaToTupleSchema<Schema>
	| TandemClientTuple

export type TandemStorageTransactionOptions = {
	/** The transaction only reads, so it needs a snapshot but no write checks. */
	readOnly: boolean
}

/**
 * The database aborted a transaction because a concurrent one wrote the same
 * data. The backend reruns the transaction's work from the start.
 */
export class TandemStorageConflictError extends errore.createTaggedError({
	name: "TandemStorageConflictError",
	message: "A concurrent transaction wrote the same data",
}) {}

export interface TandemBackendStorageApi<Schema extends AnySchema> {
	scan(args?: ScanStorageArgs): Promise<TandemTuple<Schema>[]>

	commit(writes: WriteOps<TandemTuple<Schema>>): Promise<void>

	/**
	 * Runs fn in one interactive transaction at snapshot isolation or stronger:
	 * every scan reads one snapshot, and commits apply when fn resolves. Rolls
	 * back and rejects when fn rejects. Rejects with TandemStorageConflictError
	 * when the database aborts it for a concurrent write. With it, any number of
	 * backends can share the database; without it, writers must go through one
	 * TandemBackend.
	 */
	transaction?<T>(
		fn: (storage: TandemBackendStorageApi<Schema>) => Promise<T>,
		options: TandemStorageTransactionOptions,
	): Promise<T>

	/**
	 * Optional change notifications, including external writes when supported.
	 * Notify after changes are readable through scan. Duplicate notifications are
	 * allowed. Callbacks request refreshes synchronously; do not await client pulls.
	 * Return a synchronous unsubscribe function.
	 */
	subscribe?(onChange: () => void): () => void

	close(): Promise<void>
}
