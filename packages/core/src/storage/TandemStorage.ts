import * as errore from "errore"
import type { KeyValuePair, ScanStorageArgs, WriteOps } from "tuple-database"

/** Reads and writes, either on storage itself or inside one of its transactions. */
export interface TandemStorageReadWrite<Tuple extends KeyValuePair> {
	/** Reads the current data. */
	scan(args?: ScanStorageArgs): Promise<Tuple[]>
	/** Applies all writes together, or none. */
	commit(writes: WriteOps<Tuple>): Promise<void>
}

export type TandemStorageTransactionOptions = {
	/** The transaction only reads, so it needs a snapshot but no write checks. */
	readOnly: boolean
}

/**
 * The database aborted a transaction because a concurrent one wrote the same
 * data. The caller reruns the transaction's work from the start.
 */
export class TandemStorageConflictError extends errore.createTaggedError({
	name: "TandemStorageConflictError",
	message: "A concurrent transaction wrote the same data",
}) {}

/**
 * Tandem's storage, as opposed to client storage: sorted key-value tuples
 * that Tandem reads and writes.
 */
export interface TandemStorageApi<
	Tuple extends KeyValuePair,
> extends TandemStorageReadWrite<Tuple> {
	/**
	 * Only for storage that isolates concurrent writers. Runs fn in one
	 * interactive transaction at snapshot isolation or stronger: every scan
	 * reads one snapshot, and commits apply when fn resolves. Rolls back and
	 * rejects when fn rejects, and rejects with TandemStorageConflictError when
	 * the database aborts it for a concurrent write. With it, any number of
	 * writers can share the storage. Leave it out otherwise, and do not emulate
	 * it: without it, every write must go through one TandemBackend.
	 */
	transaction?<T>(
		fn: (tx: TandemStorageReadWrite<Tuple>) => Promise<T>,
		options: TandemStorageTransactionOptions,
	): Promise<T>

	close(): Promise<void>
}
