import type {
	AnySchema,
	CollectionIdTuple,
	CollectionName,
	CollectionScanArgs,
	RelationalQuery,
	RelationalQueryResult,
	AnyRelations,
	SchemaToTupleSchema,
} from "@tanishqkancharla/tandem-core"
import {
	collectionIdToTuple,
	executeQueryAsync,
	validateUpdatePayload,
} from "@tanishqkancharla/tandem-core/internal"
import * as errore from "errore"
import type { AsyncTupleRootTransactionApi } from "tuple-database"
import { TandemBackendError } from "./TandemBackendError.js"
import type { TandemStorageTuple } from "./storage/TandemStorageTuple.js"

type CollectionTupleKey<
	Schema extends AnySchema,
	Collection extends CollectionName<Schema>,
> = CollectionIdTuple<Schema[Collection]["id"]>

type CollectionTransactionApi<
	Schema extends AnySchema,
	Collection extends CollectionName<Schema>,
> = {
	scan(args?: CollectionScanArgs<Schema[Collection]["id"]>): Promise<
		{
			key: CollectionTupleKey<Schema, Collection>
			value: Schema[Collection]
		}[]
	>
	get(
		key: CollectionTupleKey<Schema, Collection>,
	): Promise<Schema[Collection] | undefined>
	set(
		key: CollectionTupleKey<Schema, Collection>,
		value: Schema[Collection],
	): unknown
	remove(key: CollectionTupleKey<Schema, Collection>): unknown
}

function getCollectionTransaction<
	Schema extends AnySchema,
	Collection extends CollectionName<Schema>,
>(
	transaction: AsyncTupleRootTransactionApi<TandemStorageTuple<Schema>>,
	collection: Collection,
): CollectionTransactionApi<Schema, Collection> {
	// tuple-database's key filtering cannot reduce a mapped tuple union while
	// Schema is generic. Narrow the transaction once per selected collection.
	const collectionRoot = transaction as unknown as {
		subspace(
			prefix: ["record", Collection],
		): CollectionTransactionApi<Schema, Collection>
	}
	return collectionRoot.subspace(["record", collection])
}

function stageTransactionWrite(
	operation: "remove" | "set" | "update",
	write: () => void,
): TandemBackendError | undefined {
	const result = errore.try(write)
	return result instanceof Error
		? new TandemBackendError({ operation, cause: result })
		: undefined
}

export class TandemBackendTransaction<
	Schema extends AnySchema,
	Relations extends AnyRelations<Schema>,
> {
	constructor(
		private readonly tupleDbTx: AsyncTupleRootTransactionApi<
			TandemStorageTuple<Schema>
		>,
		private readonly relations: Relations,
	) {}

	async query<Query extends RelationalQuery<Schema, Relations>>(
		query: Query,
	): Promise<RelationalQueryResult<Schema, Relations, Query>> {
		// Query execution uses full record keys on the shared root transaction.
		const records = this.tupleDbTx as unknown as AsyncTupleRootTransactionApi<
			SchemaToTupleSchema<Schema>
		>
		const result = await executeQueryAsync<Schema, Relations, Query>(
			records,
			this.relations,
			query,
		).catch((cause) => new TandemBackendError({ operation: "query", cause }))
		if (result instanceof Error) throw result
		return result
	}

	async list<Collection extends CollectionName<Schema>>(
		collection: Collection,
	): Promise<Readonly<Schema[Collection]>[]> {
		const transaction = getCollectionTransaction(this.tupleDbTx, collection)
		const result = await transaction
			.scan()
			.catch((cause) => new TandemBackendError({ operation: "list", cause }))

		if (result instanceof Error) throw result
		return result.map(({ value }) => value)
	}

	async scan<Collection extends CollectionName<Schema>>(
		collection: Collection,
		args?: CollectionScanArgs<Schema[Collection]["id"]>,
	): Promise<Readonly<Schema[Collection]>[]> {
		const transaction = getCollectionTransaction(this.tupleDbTx, collection)
		const result = await transaction
			.scan(args)
			.catch((cause) => new TandemBackendError({ operation: "scan", cause }))

		if (result instanceof Error) throw result
		return result.map(({ value }) => value)
	}

	async get<Collection extends CollectionName<Schema>>(
		collection: Collection,
		id: Schema[Collection]["id"],
	): Promise<Readonly<Schema[Collection]> | undefined> {
		const transaction = getCollectionTransaction(this.tupleDbTx, collection)
		const key = collectionIdToTuple(id) as CollectionTupleKey<
			Schema,
			Collection
		>
		const result = await transaction
			.get(key)
			.catch((cause) => new TandemBackendError({ operation: "get", cause }))

		if (result instanceof Error) throw result
		return result
	}

	set<Collection extends CollectionName<Schema>>(
		collection: Collection,
		record: Schema[Collection],
	): this {
		const transaction = getCollectionTransaction(this.tupleDbTx, collection)
		const key = collectionIdToTuple(record.id) as CollectionTupleKey<
			Schema,
			Collection
		>
		const result = stageTransactionWrite("set", () => {
			transaction.set(key, record)
		})

		if (result instanceof Error) throw result
		return this
	}

	/** Assigns supplied top-level fields only if the record exists. */
	async update<Collection extends CollectionName<Schema>>(
		collection: Collection,
		id: Schema[Collection]["id"],
		payload: Partial<Omit<Schema[Collection], "id">> & { id?: never },
	): Promise<this> {
		const invalid = validateUpdatePayload(payload)
		if (invalid instanceof Error) throw invalid
		const assignments = { ...payload }
		if (Object.keys(assignments).length === 0) return this

		const transaction = getCollectionTransaction(this.tupleDbTx, collection)
		const key = collectionIdToTuple(id) as CollectionTupleKey<
			Schema,
			Collection
		>
		const existing = await transaction
			.get(key)
			.catch((cause) => new TandemBackendError({ operation: "update", cause }))
		if (existing instanceof Error) throw existing
		if (existing === undefined) return this

		const result = stageTransactionWrite("update", () => {
			transaction.set(key, { ...existing, ...assignments })
		})
		if (result instanceof Error) throw result
		return this
	}

	remove<Collection extends CollectionName<Schema>>(
		collection: Collection,
		id: Schema[Collection]["id"],
	): this {
		const transaction = getCollectionTransaction(this.tupleDbTx, collection)
		const key = collectionIdToTuple(id) as CollectionTupleKey<
			Schema,
			Collection
		>
		const result = stageTransactionWrite("remove", () => {
			transaction.remove(key)
		})

		if (result instanceof Error) throw result
		return this
	}

	async cancel(): Promise<void> {
		const result = await this.tupleDbTx
			.cancel()
			.catch((cause) => new TandemBackendError({ operation: "cancel", cause }))
		if (result instanceof Error) throw result
	}

	/**
	 * @internal
	 * Staged record writes. Set values are full records, including merged updates.
	 */
	recordWrites() {
		const { set, remove } = this.tupleDbTx.writes
		return {
			set: set.filter(({ key }) => key[0] === "record"),
			remove: remove.filter((key) => key[0] === "record"),
		}
	}

	/**
	 * @internal
	 */
	async commit(): Promise<boolean> {
		const hasWrites =
			this.tupleDbTx.writes.set.length > 0 ||
			this.tupleDbTx.writes.remove.length > 0
		await this.tupleDbTx.commit()
		return hasWrites
	}
}
