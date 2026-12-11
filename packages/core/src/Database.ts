import * as errore from "errore"
import {
	InMemoryTupleStorage,
	type ReadOnlyTupleDatabaseClientApi,
	subscribeQuery,
	TupleDatabase,
	TupleDatabaseClient,
	type WriteOps,
} from "tuple-database"
import {
	type AnySchema,
	type AnyRelations,
	type CollectionId,
	type CollectionName,
	collectionIdToTuple,
	type RuntimeSchemaDefinition,
	type SchemaToTupleSchema,
} from "./schema/Schema.js"
import {
	type RelationalQuery,
	type RelationalQueryResult,
	type AggregateQuery,
	type AggregateGroupFields,
	type GroupedAggregateRow,
	type ScanWindow,
} from "./query/Query.js"
import {
	executeQuerySync,
	executeScanWindowSync,
	type ScanWindowRecord,
} from "./query/executeQuery.js"
import { subscribeAggregate } from "./query/aggregateQuery.js"
import {
	TandemClientStorage,
	type TandemClientBase,
	type TandemClientStorageApi,
	type TandemClientTuple,
	WriteOpsApi,
} from "./clientStorage/TandemClientStorage.js"
import {
	type MutationId,
	type MutationOp,
	type SetMutationOp,
	type RemoveMutationOp,
	type TupleClientBase,
	type TupleClientMutator,
	type TupleClientOutbox,
	type TupleClientRecord,
	Transaction,
} from "./transaction/Transaction.js"
import type {
	ClientId,
	Cookie,
	Patch,
	PullResponse,
} from "./sync/TandemClientSync.js"
import type { MutatorCall } from "./mutator/Mutator.js"
import type { LoggerApi } from "./utils/Logger.js"
import type { RngApi } from "./utils/randomId.js"
import { ThrottleQueue } from "./utils/ThrottleQueue.js"
import { Timer, type TimerApi } from "./utils/Timer.js"
import { tag, unreachable, type Unsubscribe } from "./utils/typeUtils.js"

class ClientStorageError extends errore.createTaggedError({
	name: "ClientStorageError",
	message: "Client storage $operation failed",
}) {}

function mutationOpToRecordKey<Schema extends AnySchema>(
	op: MutationOp<Schema>,
): TupleClientRecord<Schema>["key"] {
	switch (op.type) {
		case "set":
			return [op.collection, ...collectionIdToTuple<CollectionId>(op.value.id)]
		case "remove":
		case "update":
			return [op.collection, ...collectionIdToTuple<CollectionId>(op.id)]
		default:
			return unreachable(op)
	}
}

function applyOp<Schema extends AnySchema>(
	transaction: Transaction<Schema>,
	op: MutationOp<Schema>,
): void {
	const key = mutationOpToRecordKey(op)
	switch (op.type) {
		case "set":
			transaction.records.set(key, op.value)
			return
		case "remove":
			transaction.records.remove(key)
			return
		case "update": {
			const current = transaction.records.get(key)
			if (current !== undefined) {
				transaction.records.set(key, { ...current, ...op.payload })
			}
			return
		}
		default:
			return unreachable(op)
	}
}

function writeServerValue<Schema extends AnySchema>(
	transaction: Transaction<Schema>,
	key: TupleClientRecord<Schema>["key"],
	server: TandemClientBase<Schema[CollectionName<Schema>]>["server"],
) {
	switch (server.type) {
		case "set":
			transaction.records.set(key, server.value)
			return
		case "remove":
			transaction.records.remove(key)
			return
		default:
			unreachable(server)
	}
}

export type DatabaseArgs<
	Schema extends AnySchema,
	Relations extends AnyRelations<Schema>,
> = {
	schema?: RuntimeSchemaDefinition<Schema>
	relations?: Relations
	clientStorage?: TandemClientStorageApi<Schema>
	initialClientId?: ClientId
	clientStorageWriteInterval: number | TimerApi
	logger: LoggerApi
	rng: RngApi
}

export class Database<
	Schema extends AnySchema,
	Relations extends AnyRelations<Schema> = AnyRelations<Schema>,
> {
	// Root operations span every namespace; typed subspace views recover Schema below.
	private readonly tupleDb: TupleDatabaseClient<TandemClientTuple<AnySchema>>

	private readonly clientStorage?: TandemClientStorage<Schema>
	private readonly logger: LoggerApi
	private readonly rng: RngApi
	readonly schema?: RuntimeSchemaDefinition<Schema>
	readonly relations?: Relations
	private readonly clientStorageWriteQueue?: ThrottleQueue<void | ClientStorageError>
	private storageWrites: WriteOps<TandemClientTuple<AnySchema>> = {}
	private storageClearQueued = false
	private initialized = false
	readonly ready: Promise<void>

	get isReady() {
		return this.initialized
	}

	// tuple-database cannot reduce namespace filters over our generic mapped schema.
	// The prefix fixes the namespace, so only these views assert its Schema-specific values.
	private get records() {
		return this.tupleDb.subspace(["record"]) as unknown as TupleDatabaseClient<
			TupleClientRecord<Schema>
		>
	}

	private get bases() {
		return this.tupleDb.subspace(["base"]) as unknown as TupleDatabaseClient<
			TupleClientBase<Schema>
		>
	}

	get outbox() {
		return this.tupleDb.subspace(["outbox"]) as unknown as TupleDatabaseClient<
			TupleClientOutbox<Schema>
		>
	}

	get mutators() {
		return this.tupleDb.subspace([
			"mutator",
		]) as unknown as TupleDatabaseClient<TupleClientMutator>
	}

	private get sessions() {
		return this.tupleDb.subspace([
			"session",
		]) as unknown as TupleDatabaseClient<{
			key: [ClientId]
			value: { lastMutationId?: MutationId; scanWindow?: ScanWindow<Schema> }
		}>
	}

	get replica() {
		// Sync operations run only after hydration has restored or initialized this tuple.
		const replica = this.tupleDb.get(["replica"])
		if (!replica) throw new Error("Replica is not initialized")
		return replica
	}

	private initializeReplica(clientId: ClientId) {
		this.tupleDb.commit({
			set: [
				{
					key: ["replica"],
					value: { clientId, lastIssuedMutationId: tag<MutationId>(0) },
				},
			],
		})
	}

	constructor({
		logger,
		schema,
		relations,
		clientStorage,
		initialClientId,
		clientStorageWriteInterval,
		rng,
	}: DatabaseArgs<Schema, Relations>) {
		this.logger = logger
		this.schema = schema
		this.relations = relations
		this.clientStorage = clientStorage
			? new TandemClientStorage(clientStorage, (error) => {
					// TODO: clean up? What should we do when storage fails?
					this.logger.error({ message: "storage error", error })
				})
			: undefined

		this.rng = rng
		this.tupleDb = new TupleDatabaseClient(
			new TupleDatabase(new InMemoryTupleStorage(), { rng }),
		)

		const clientStorageWriteTimer =
			typeof clientStorageWriteInterval === "number"
				? new Timer({ interval: clientStorageWriteInterval })
				: clientStorageWriteInterval
		if (this.clientStorage) {
			this.clientStorageWriteQueue = new ThrottleQueue(
				() => this.persistStorageBatch(),
				clientStorageWriteTimer,
			)
		}
		const initialize = () => {
			// Hydration restores an existing checkpoint; do not enqueue it for saving again.
			if (this.clientStorage)
				this.tupleDb.subscribe({}, (writes) => {
					this.storageWrites = WriteOpsApi.merge(this.storageWrites, writes)
					void this.persistClientStorage()?.then(
						(result) => {
							if (result instanceof Error)
								this.logger.error({
									message: "error committing to storage",
									error: result,
								})
						},
						(error) =>
							this.logger.error({
								message: "error committing to storage",
								error,
							}),
					)
				})
			if (initialClientId && !this.tupleDb.get(["replica"]))
				this.initializeReplica(initialClientId)
			this.initialized = true
		}
		if (this.clientStorage) {
			this.ready = this.loadFromStorage(this.clientStorage).then((result) => {
				if (result instanceof Error) throw result
				initialize()
			})
		} else {
			initialize()
			this.ready = Promise.resolve()
		}
	}

	clear(clientId?: ClientId) {
		// Supersede queued old-session writes; an active batch finishes before the clear batch.
		this.storageWrites = {}
		this.storageClearQueued = true
		const tx = this.tupleDb.transact(this.rng.randomId())
		for (const { key } of tx.scan({})) tx.remove(key)
		if (clientId)
			tx.set(["replica"], {
				clientId,
				lastIssuedMutationId: tag<MutationId>(0),
			})
		tx.commit()
		return this.flushClientStorage()
	}

	/**
	 * What if values in storage changes?
	 * What if storage too big to load all at once?
	 */
	private async loadFromStorage(storage: TandemClientStorage<Schema>) {
		this.logger.info({ message: "loading from storage" })
		const checkpoint = await storage
			.scan()
			.catch((cause) => new ClientStorageError({ operation: "scan", cause }))
		if (checkpoint instanceof Error) return checkpoint
		// Restore Schema-specific storage values into the namespace-wide root view.
		this.tupleDb.commit({ set: checkpoint as TandemClientTuple<AnySchema>[] })
		// Pulls send only what changed since the view the cookie names, so the
		// replica must match that view. A saved one may not: a crashed instance's
		// save can land after this load. The first pull fetches a full snapshot.
		const replica = this.tupleDb.get(["replica"])
		if (replica?.cookie === undefined) return
		const { cookie: _cookie, ...uncookied } = replica
		this.tupleDb.commit({ set: [{ key: ["replica"], value: uncookied }] })
	}

	private async persistStorageBatch() {
		const writes = this.storageWrites
		const clear = this.storageClearQueued
		this.storageWrites = {}
		this.storageClearQueued = false
		await this.ready
		const result = await (async () => {
			if (clear) {
				const cleared = await this.clientStorage!.clear().catch(
					(cause) => new ClientStorageError({ operation: "clear", cause }),
				)
				if (cleared instanceof Error) return cleared
			}
			if (!writes.set?.length && !writes.remove?.length) return
			// The root spans all namespaces; storage restores the configured schema at its boundary.
			return this.clientStorage!.commit(
				writes as WriteOps<TandemClientTuple<Schema>>,
			).catch((cause) => new ClientStorageError({ operation: "commit", cause }))
		})()
		if (result instanceof Error && !this.storageClearQueued) {
			this.storageWrites = WriteOpsApi.merge(writes, this.storageWrites)
			this.storageClearQueued = clear
		}
		return result
	}

	persistClientStorage() {
		if (
			!this.storageClearQueued &&
			!this.storageWrites.set?.length &&
			!this.storageWrites.remove?.length
		)
			return this.clientStorageWriteQueue?.flush()
		return this.clientStorageWriteQueue?.enqueue()
	}

	/**
	 * Flush any pending writes to storage immediately.
	 */
	async flushClientStorage() {
		await this.ready
		void this.persistClientStorage()
		return this.clientStorageWriteQueue?.flush()
	}

	transact(): Transaction<Schema> {
		return new Transaction<Schema>(this.tupleDb.transact(this.rng.randomId()))
	}

	commit(transaction: Transaction<Schema>) {
		transaction.tupleDbTx.commit()
	}

	/** Commit a pending mutation and optional tab forwarding receipt atomically. */
	commitMutation(
		transaction: Transaction<Schema>,
		mutator?: MutatorCall,
		forwarded?: { clientId: ClientId; mutationId: MutationId },
	): MutationId {
		const tx = transaction.tupleDbTx
		const replica = this.replica
		const id = tag<MutationId>(replica.lastIssuedMutationId + 1)
		for (const op of transaction.ops) {
			const recordKey = mutationOpToRecordKey(op)
			// Pending bookkeeping reads the current checkpoint, not the user's draft read set.
			const base = this.bases.get(recordKey)
			// The draft already contains optimistic edits; capture the committed record instead.
			const value = this.records.get(recordKey)
			transaction.bases.set(recordKey, {
				server:
					base?.server ??
					(value === undefined ? { type: "remove" } : { type: "set", value }),
				lastWrittenBy: id,
			})
		}
		transaction.outbox.set([id], [...transaction.ops])
		if (mutator) transaction.mutators.set([id], mutator)
		tx.set(["replica"], { ...replica, lastIssuedMutationId: id })
		if (forwarded) {
			tx.set(["tab-write", forwarded.clientId, forwarded.mutationId], {
				clientId: replica.clientId,
				mutationId: id,
			})
			tx.set(["session", forwarded.clientId], {
				...this.sessions.get([forwarded.clientId]),
				lastMutationId: forwarded.mutationId,
			})
		}
		tx.commit()
		return id
	}

	/** The last mutation this replica committed for a forwarding tab session. */
	sessionLastMutationId(clientId: ClientId): MutationId | undefined {
		return this.sessions.get([clientId])?.lastMutationId
	}

	tabWrite(clientId: ClientId, mutationId: MutationId) {
		return this.tupleDb.get(["tab-write", clientId, mutationId])
	}

	forgetTabWrite(clientId: ClientId, mutationId: MutationId) {
		this.tupleDb.commit({ remove: [["tab-write", clientId, mutationId]] })
	}

	/** Removes a tab session's receipts and returns them. */
	forgetTabWrites(clientId: ClientId) {
		const receipts = this.tupleDb.scan({ prefix: ["tab-write", clientId] })
		this.tupleDb.commit({ remove: receipts.map(({ key }) => key) })
		return receipts.map(({ value }) => value)
	}

	/** Saves a tab session's queries, so a later leader keeps syncing them. */
	setSessionScanWindow(
		clientId: ClientId,
		scanWindow: ScanWindow<Schema> | undefined,
	) {
		const { scanWindow: _previous, ...session } =
			this.sessions.get([clientId]) ?? {}
		const tx = this.tupleDb.transact(this.rng.randomId())
		if (scanWindow) tx.set(["session", clientId], { ...session, scanWindow })
		else if (session.lastMutationId !== undefined)
			tx.set(["session", clientId], session)
		else tx.remove(["session", clientId])
		tx.commit()
	}

	sessionScanWindows(): {
		clientId: ClientId
		scanWindow: ScanWindow<Schema>
	}[] {
		return this.sessions
			.scan()
			.flatMap(({ key: [clientId], value: { scanWindow } }) =>
				scanWindow ? [{ clientId, scanWindow }] : [],
			)
	}

	/** Every record, which restores a tab when it joins the leader. */
	scanRecords(): ScanWindowRecord<Schema>[] {
		return this.records
			.scan()
			.map(
				({ key, value }) =>
					({ collection: key[0], value }) as ScanWindowRecord<Schema>,
			)
	}

	scanWindow(scanWindow: ScanWindow<Schema>) {
		// Scan windows only read the record namespace, like queries.
		return executeScanWindowSync<Schema, AnyRelations<Schema>>(
			this.tupleDb as unknown as ReadOnlyTupleDatabaseClientApi<
				SchemaToTupleSchema<Schema>
			>,
			this.relations ?? {},
			scanWindow,
		)
	}

	/** Calls back after each commit that writes records. */
	subscribeToRecords(callback: () => void): Unsubscribe {
		return this.tupleDb.subscribe({ prefix: ["record"] }, callback)
	}

	applyPull(response: PullResponse<Schema>): void {
		this.reconcile(response, response.cookie)
	}

	/** Replace a tab's leader view while preserving edits the leader has not included. */
	applyTabView({
		records,
		lastMutationId,
	}: {
		records: Patch<Schema>["set"]
		lastMutationId: MutationId
	}): void {
		this.reconcile({ patch: { reset: true, set: records }, lastMutationId })
	}

	/** Pulls pass a cookie; tab views do not. */
	private reconcile(
		{
			patch,
			lastMutationId,
		}: Pick<PullResponse<Schema>, "patch" | "lastMutationId">,
		cookie?: Cookie,
	): void {
		const transaction = this.transact()
		const tx = transaction.tupleDbTx
		const { records, bases, outbox, mutators } = transaction
		if (patch.reset) {
			for (const { key } of records.scan()) records.remove(key)
			for (const { key, value } of bases.scan()) {
				bases.set(key, { ...value, server: { type: "remove" } })
			}
		}
		for (const op of patch.set ?? [])
			this.applyServerOp(transaction, { type: "set", ...op })
		for (const op of patch.remove ?? [])
			this.applyServerOp(transaction, { type: "remove", ...op })
		for (const { key } of outbox.scan({ lte: [lastMutationId] }))
			outbox.remove(key)
		for (const { key } of mutators.scan({ lte: [lastMutationId] }))
			mutators.remove(key)
		const trackedBases = bases.scan()
		for (const { key, value } of trackedBases)
			writeServerValue(transaction, key, value.server)
		// Preserve mutation and operation order; write() reorders removes before sets.
		for (const { value: ops } of outbox.scan()) {
			for (const op of ops) applyOp(transaction, op)
		}
		// Restoration still needs acknowledged bases, especially for records outside the scan window.
		for (const { key, value } of trackedBases) {
			if (value.lastWrittenBy <= lastMutationId) bases.remove(key)
		}
		if (cookie !== undefined) tx.set(["replica"], { ...this.replica, cookie })
		tx.commit()
	}

	private applyServerOp(
		transaction: Transaction<Schema>,
		op: SetMutationOp<Schema> | RemoveMutationOp<Schema>,
	): void {
		const recordKey = mutationOpToRecordKey(op)
		const base = transaction.bases.get(recordKey)
		if (base) {
			const server: TandemClientBase<Schema[CollectionName<Schema>]>["server"] =
				(() => {
					switch (op.type) {
						case "set":
							return { type: "set", value: op.value }
						case "remove":
							return { type: "remove" }
						default:
							return unreachable(op)
					}
				})()
			transaction.bases.set(recordKey, {
				...base,
				server,
			})
		}
		applyOp(transaction, op)
	}

	subscribe<
		Collection extends CollectionName<Schema>,
		const Keys extends readonly AggregateGroupFields<Schema[Collection]>[],
		Result extends Record<string, unknown>,
	>(
		query: AggregateQuery<Schema, Collection, Result, Keys> & { groupBy: Keys },
		callback: (
			result: GroupedAggregateRow<Schema[Collection], Keys, Result>[],
		) => void,
	): {
		result: GroupedAggregateRow<Schema[Collection], Keys, Result>[]
		destroy: () => void
	}
	subscribe<Collection extends CollectionName<Schema>, Result>(
		query: AggregateQuery<Schema, Collection, Result>,
		callback: (result: Result) => void,
	): { result: Result; destroy: () => void }
	subscribe<Query extends RelationalQuery<Schema, Relations>>(
		query: Query,
		callback: (result: RelationalQueryResult<Schema, Relations, Query>) => void,
	): {
		result: RelationalQueryResult<Schema, Relations, Query>
		destroy: () => void
	}
	subscribe(
		query:
			| RelationalQuery<Schema, Relations>
			| AggregateQuery<Schema, CollectionName<Schema>, unknown, any>,
		callback: (result: any) => void,
	): { result: any; destroy: () => void } {
		if ("aggregate" in query) {
			return subscribeAggregate(
				this.tupleDb as unknown as TupleDatabaseClient<
					SchemaToTupleSchema<Schema>
				>,
				query as never,
				callback,
			)
		}
		return subscribeQuery(
			this.tupleDb,
			(db) => this.executeQuery(db, query),
			callback,
		)
	}

	query<
		Collection extends CollectionName<Schema>,
		const Keys extends readonly AggregateGroupFields<Schema[Collection]>[],
		Result extends Record<string, unknown>,
	>(
		query: AggregateQuery<Schema, Collection, Result, Keys> & { groupBy: Keys },
	): GroupedAggregateRow<Schema[Collection], Keys, Result>[]
	query<Collection extends CollectionName<Schema>, Result>(
		query: AggregateQuery<Schema, Collection, Result>,
	): Result
	query<Query extends RelationalQuery<Schema, Relations>>(
		query: Query,
	): RelationalQueryResult<Schema, Relations, Query>
	query(
		query:
			| RelationalQuery<Schema, Relations>
			| AggregateQuery<Schema, CollectionName<Schema>, unknown, any>,
	): any {
		if ("aggregate" in query) {
			const { result, destroy } = this.subscribe(query as never, () => {})
			destroy()
			return result
		}
		return this.executeQuery(this.tupleDb, query)
	}

	private executeQuery<Query extends RelationalQuery<Schema, Relations>>(
		db: ReadOnlyTupleDatabaseClientApi<TandemClientTuple<AnySchema>>,
		query: Query,
	): RelationalQueryResult<Schema, Relations, Query> {
		// Queries only read the record namespace; narrow the generic mapped tuple union here.
		return executeQuerySync<Schema, Relations, Query>(
			db as unknown as ReadOnlyTupleDatabaseClientApi<
				SchemaToTupleSchema<Schema>
			>,
			this.relations,
			query,
		)
	}
}
