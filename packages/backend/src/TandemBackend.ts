import type {
	AnySchema,
	AnyMutators,
	ClientId,
	CollectionName,
	Cookie,
	Json,
	Mutation,
	MutationId,
	MutationOp,
	MutationRejection,
	MutatorArgs,
	MutatorArgsOf,
	MutateApi,
	MutatorCall,
	MutatorContext,
	MutatorTransaction,
	PatchRemoveOp,
	RelationalQuery,
	RelationalQueryResult,
	RemoteApi,
	RemoteInvalidRequestError,
	RemoteMutationGapError,
	RngApi,
	AnyRelations,
	RuntimeSchemaDefinition,
	SchemaToTupleSchema,
	TandemStorageApi,
	TandemStorageReadWrite,
} from "@tanishqkancharla/tandem-core"
import {
	tag,
	TandemStorageConflictError,
	unreachable,
} from "@tanishqkancharla/tandem-core"
import {
	collectionIdToTuple,
	executeQueryAsync,
	executeScanWindowAsync,
	InvalidScanWindowError,
	UpdatePayloadError,
	validateMutatorArgs,
} from "@tanishqkancharla/tandem-core/internal"
import type { ScanWindowRecord } from "@tanishqkancharla/tandem-core/internal"
import type { TandemSyncEngineApi } from "@tanishqkancharla/tandem-sync"
import * as errore from "errore"
import { AsyncTupleDatabaseClient } from "tuple-database"
import type {
	AsyncTupleDatabaseApi,
	AsyncTupleRootTransactionApi,
	ReadOnlyAsyncTupleDatabaseClientApi,
	WriteOps,
} from "tuple-database"
import {
	recordFingerprint,
	type RecordFingerprint,
} from "./recordFingerprint.js"
import { TandemBackendError } from "./TandemBackendError.js"
import { TandemBackendTransaction } from "./TandemBackendTransaction.js"
import type {
	TandemClientAckTuple,
	TandemStorageTuple,
} from "./storage/TandemStorageTuple.js"

export type TandemBackendArgs<
	Schema extends AnySchema,
	Relations extends AnyRelations<Schema>,
	Mutators extends AnyMutators<Schema> = {},
	RequestContext = unknown,
> = {
	schema: RuntimeSchemaDefinition<Schema>
	relations: Relations
	storage: TandemStorageApi<TandemStorageTuple<NoInfer<Schema>>>
	mutators?: Mutators
	hooks?: (
		request: RequestContext | undefined,
	) => ServerMutatorHooks<Schema, Relations, Mutators>
	rng?: RngApi
	/**
	 * Told each pull's window and the collections each commit wrote, so it can poke
	 * clients. Without one, clients sync through their own pushes and
	 * fallback pulls.
	 */
	engine?: TandemSyncEngineApi<NoInfer<Schema>>
}

type SyncedRecordKey<
	Schema extends AnySchema,
	Collection extends CollectionName<Schema> = CollectionName<Schema>,
> = {
	[CurrentCollection in Collection]: {
		collection: CurrentCollection
		id: Schema[CurrentCollection]["id"]
	}
}[Collection]

type ViewRecord<Schema extends AnySchema> = {
	key: SyncedRecordKey<Schema>
	/** Undefined for values without a canonical form, which always resend. */
	fingerprint: RecordFingerprint | undefined
}

type PullView<Schema extends AnySchema> = {
	cookie: Cookie
	/**
	 * Records the latest pull put in the client's view, by record ID, with a
	 * fingerprint of the value it sent. A pull with this view's cookie sends
	 * only records that are new or whose fingerprint changed.
	 */
	records: Map<string, ViewRecord<Schema>>
}

/** Request identity available to authorization and post-commit work. */
export type ServerMutatorContext = {
	location: "server"
	clientId: ClientId
	mutationId: MutationId
} & { source: "client" | "server" }

type ServerMutator<
	Schema extends AnySchema,
	Relations extends AnyRelations<Schema>,
	Args = Json,
> = {
	args: MutatorArgs<Json, Args>
	run: (
		tx: MutatorTransaction<Schema>,
		args: Args,
		ctx: MutatorContext,
	) => unknown
	authorize?: (
		tx: TandemBackendTransaction<Schema, Relations>,
		args: Args,
		ctx: ServerMutatorContext,
	) => unknown
	afterCommit?: (args: Args, ctx: ServerMutatorContext) => unknown
}

type ServerMutators<
	Schema extends AnySchema,
	Relations extends AnyRelations<Schema>,
> = {
	// oxlint-disable-next-line typescript/no-explicit-any
	[name: string]: ServerMutator<Schema, Relations, any>
}

/** Contextually types the hooks for a registry of shared definitions. */
export type ServerMutatorHooks<
	Schema extends AnySchema,
	Relations extends AnyRelations<Schema>,
	Shared extends AnyMutators<Schema>,
> = {
	[Name in keyof Shared]?: {
		authorize?: (
			tx: TandemBackendTransaction<Schema, Relations>,
			args: MutatorArgsOf<Shared[Name]>,
			ctx: ServerMutatorContext,
		) => unknown
		afterCommit?: (
			args: MutatorArgsOf<Shared[Name]>,
			ctx: ServerMutatorContext,
		) => unknown
	}
}

export type TandemBackendPushOptions<RequestContext = unknown> = {
	context?: RequestContext
	/** Raw operation pushes are refused by default when mutators are registered. */
	allowOps?: boolean
}

class MutatorRunError extends errore.createTaggedError({
	name: "MutatorRunError",
	message: "Mutator $mutator threw",
}) {}

class TransactionCallbackError extends errore.createTaggedError({
	name: "TransactionCallbackError",
	message: "Transaction callback threw",
}) {}

function reportEngineFailure(cause: unknown) {
	console.error(new TandemBackendError({ operation: "poke", cause }))
}

function rejectionMessage(error: unknown) {
	return error instanceof Error ? error.message : String(error)
}

/** Attempts per mutation or pull before a conflict is returned to the caller. */
const maxTransactionAttempts = 10

type TupleClient<Schema extends AnySchema> = AsyncTupleDatabaseClient<
	TandemStorageTuple<Schema>
>

/**
 * What one mutation's transaction did, for the work that must wait until it
 * commits. `collections` is undefined when it wrote nothing.
 */
type AppliedMutation<Schema extends AnySchema> = {
	collections?: CollectionName<Schema>[]
	rejection?: MutationRejection
	afterCommit?: () => unknown
}

function scanWindowRecordToKey<
	Schema extends AnySchema,
	Collection extends CollectionName<Schema>,
>(
	record: ScanWindowRecord<Schema, Collection>,
): SyncedRecordKey<Schema, Collection> {
	return { collection: record.collection, id: record.value.id }
}

function recordId<Schema extends AnySchema>(key: SyncedRecordKey<Schema>) {
	return JSON.stringify([key.collection, ...collectionIdToTuple(key.id)])
}

async function applyMutationOperation<
	Schema extends AnySchema,
	Relations extends AnyRelations<Schema>,
>(
	transaction: TandemBackendTransaction<Schema, Relations>,
	operation: MutationOp<Schema>,
): Promise<TandemBackendError | RemoteInvalidRequestError | undefined> {
	switch (operation.type) {
		case "set":
			return errore.try({
				try: () => {
					transaction.set(operation.collection, operation.value)
					return undefined
				},
				catch: (cause) => new TandemBackendError({ operation: "push", cause }),
			})
		case "remove":
			return errore.try({
				try: () => {
					transaction.remove(operation.collection, operation.id)
					return undefined
				},
				catch: (cause) => new TandemBackendError({ operation: "push", cause }),
			})
		case "update": {
			const updated = await transaction
				.update(operation.collection, operation.id, operation.payload)
				.catch((cause) =>
					cause instanceof UpdatePayloadError
						? cause
						: new TandemBackendError({ operation: "push", cause }),
				)
			if (updated instanceof UpdatePayloadError) {
				return {
					error: "invalid-request",
					message: updated.message,
				}
			}
			if (updated instanceof Error) return updated
			return
		}
		default:
			return unreachable(operation)
	}
}

/**
 * Errors storage adapters threw. A server mutator that hits one has not refused
 * its mutation, so the mutation stays pending instead of being rejected. Marked
 * rather than wrapped, so callers still see the adapter's error as the cause.
 */
const storageFailures = new WeakSet<object>()

function isStorageFailure(error: unknown): boolean {
	const seen = new Set<unknown>()
	for (let current = error; current instanceof Error; current = current.cause) {
		if (seen.has(current)) return false
		seen.add(current)
		if (storageFailures.has(current)) return true
	}
	return false
}

function tandemStorageToTupleDatabase<Schema extends AnySchema>(
	storage: TandemStorageReadWrite<TandemStorageTuple<Schema>>,
): AsyncTupleDatabaseApi {
	const mark = (cause: unknown) => {
		if (typeof cause === "object" && cause !== null) storageFailures.add(cause)
		throw cause
	}
	return {
		scan: (args) => storage.scan(args).catch(mark),
		commit: (writes) =>
			storage
				.commit(writes as WriteOps<TandemStorageTuple<Schema>>)
				.catch(mark),
		cancel: () => Promise.resolve(),
		subscribe: () =>
			Promise.reject(new Error("TandemBackend does not support subscriptions")),
		close: () => Promise.resolve(),
	}
}

/**
 * Runs mutators, pulls, and queries against storage. It holds no
 * connections: an optional sync engine hears each pull's window and each
 * commit's collections, and pokes clients.
 */
export class TandemBackend<
	Schema extends AnySchema,
	Relations extends AnyRelations<Schema>,
	Mutators extends AnyMutators<Schema> = {},
	RequestContext = unknown,
> {
	readonly schema: RuntimeSchemaDefinition<Schema>
	private readonly relations: Relations
	private readonly mutators?: Mutators
	/** Server-owned named calls, bound to this instance at registration. */
	readonly mutate: MutateApi<Mutators>
	private readonly hooks?: TandemBackendArgs<
		Schema,
		Relations,
		Mutators,
		RequestContext
	>["hooks"]
	private readonly views = new Map<ClientId, PullView<Schema>>()
	private readonly engine?: TandemSyncEngineApi<Schema>
	private readonly storage: TandemStorageApi<TandemStorageTuple<Schema>>
	private readonly rng?: RngApi
	// Identifies this instance's server-owned named mutations to their hooks.
	private readonly instanceId: string
	private directMutationId = 0
	// Tuple transactions batch writes but do not snapshot reads or serialize
	// asynchronous storage commits. Without storage transactions, order sync
	// reads and commits here.
	private queue: Promise<void> = Promise.resolve()

	constructor(
		args: TandemBackendArgs<Schema, Relations, Mutators, RequestContext>,
	) {
		this.schema = args.schema
		this.engine = args.engine
		this.relations = args.relations
		this.mutators = args.mutators
		this.hooks = args.hooks
		this.mutate = Object.fromEntries(
			Object.keys(args.mutators ?? {}).map((name) => [
				name,
				(input: Json) => this.runNamedMutator(name, input),
			]),
		) as unknown as MutateApi<Mutators>
		this.rng = args.rng
		this.instanceId = args.rng?.randomId() ?? crypto.randomUUID()
		this.storage = args.storage
	}

	/**
	 * Runs `fn` in one transaction and commits its staged writes when it
	 * resolves. On storage that isolates concurrent writers (such as PostgreSQL
	 * or MySQL), a conflicting write rolls back and reruns `fn` on fresh data,
	 * so `fn` should not perform effects outside the transaction.
	 */
	async transaction<Result>(
		fn: (
			tx: TandemBackendTransaction<Schema, Relations>,
		) => Promise<Result> | Result,
	): Promise<Result> {
		const outcome = await this.atomically(async (db) => {
			const tupleTx = db.transact(this.rng?.randomId())
			const tx = new TandemBackendTransaction(tupleTx, this.relations)
			const ran = await Promise.resolve()
				.then(() => fn(tx))
				.then(
					(value) => ({ value }),
					(cause: unknown) => new TransactionCallbackError({ cause }),
				)
			if (ran instanceof Error) {
				await tupleTx.cancel().catch(() => undefined)
				return ran
			}
			const collections = await this.commitTupleTransaction(tupleTx, "commit")
			if (collections instanceof Error) return collections
			return { value: ran.value, collections }
		}, "commit")
		if (outcome instanceof TransactionCallbackError) throw outcome.cause
		if (outcome instanceof Error) throw outcome
		await this.announce(outcome.collections, undefined)
		return outcome.value
	}

	private registered(
		name: string,
		request?: RequestContext,
	): ServerMutators<Schema, Relations>[string] | Error | undefined {
		if (!this.mutators || !Object.hasOwn(this.mutators, name)) return
		const hooks = errore.try({
			try: () => this.hooks?.(request)?.[name as keyof Mutators],
			catch: (cause) => new MutatorRunError({ mutator: name, cause }),
		})
		if (hooks instanceof Error) return hooks
		return {
			...this.mutators[name as keyof Mutators],
			...(hooks?.authorize && { authorize: hooks.authorize }),
			...(hooks?.afterCommit && { afterCommit: hooks.afterCommit }),
		} as ServerMutators<Schema, Relations>[string]
	}

	/** Run a registered named mutator for server-owned work such as a stream chunk. */
	private async runNamedMutator(name: string, input: Json): Promise<void> {
		const definition = this.registered(name)
		if (definition instanceof Error) throw definition
		if (!definition) throw new Error(`Unknown mutator ${name}`)
		let args: unknown
		// The instance ID keeps these unique across instances; a retry keeps both.
		const context: ServerMutatorContext = {
			location: "server",
			source: "server",
			clientId: this.instanceId as unknown as ClientId,
			mutationId: tag<MutationId>(++this.directMutationId),
		}
		const collections = await this.atomically(
			async (db) => {
				const tupleTx = db.transact(this.rng?.randomId())
				const transaction = new TandemBackendTransaction(
					tupleTx,
					this.relations,
				)
				const ran = await Promise.resolve()
					.then(async () => {
						const authorized = await definition.authorize?.(
							transaction,
							args,
							context,
						)
						if (authorized instanceof Error) return authorized
						return definition.run(transaction, args, context)
					})
					.catch(
						(cause: unknown) => new MutatorRunError({ mutator: name, cause }),
					)
				if (ran instanceof Error) {
					await tupleTx.cancel().catch(() => undefined)
					return ran
				}
				return this.commitTupleTransaction(tupleTx, "commit")
			},
			"commit",
			async () => {
				// Reserve queue position on non-transactional storage before awaiting
				// validation, and validate once before opening a storage transaction.
				const parsed = await validateMutatorArgs(name, definition.args, input)
				if (parsed instanceof Error) return parsed
				args = parsed
			},
		)
		if (collections instanceof Error) throw collections
		await this.announce(collections, undefined)
		if (definition.afterCommit)
			this.runEffect(() => definition.afterCommit!(args, context))
	}

	/**
	 * Frees the memory that lets the client's next pull send only changes.
	 * Its next pull then gets every record.
	 */
	forget(clientId: ClientId) {
		this.views.delete(clientId)
	}

	push = (
		{ clientId, mutations }: Parameters<RemoteApi<Schema>["push"]>[0],
		options: TandemBackendPushOptions<RequestContext> = {},
	): ReturnType<RemoteApi<Schema>["push"]> =>
		this.applyPush(clientId, mutations, options).then((result) =>
			result instanceof Error
				? ({ error: "unavailable", message: result.message } as const)
				: result,
		)

	pull: RemoteApi<Schema>["pull"] = (args) =>
		this.readPull(args).then((result) =>
			result instanceof Error
				? ({ error: "unavailable", message: result.message } as const)
				: result,
		)

	private queued<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.queue.then(operation)
		this.queue = result.then(
			() => undefined,
			() => undefined,
		)
		return result
	}

	/**
	 * Runs work so its reads see one snapshot and its writes commit together.
	 * With storage transactions, each attempt runs in its own transaction over
	 * a fresh tuple database, and an attempt the database aborts for a
	 * conflict runs again on fresh data. Without them, work runs in this
	 * instance's queue. An error work returns rolls the attempt back and is
	 * returned as is; other failures return as a TandemBackendError.
	 */
	private async atomically<Result, BeforeError extends Error = never>(
		work: (db: TupleClient<Schema>) => Promise<Result>,
		operation: "push" | "pull" | "commit" | "query",
		beforeSnapshot?: () => Promise<BeforeError | undefined>,
	): Promise<Result | TandemBackendError | BeforeError> {
		const run = (storage: TandemStorageReadWrite<TandemStorageTuple<Schema>>) =>
			work(new AsyncTupleDatabaseClient(tandemStorageToTupleDatabase(storage)))
		if (!this.storage.transaction)
			return this.queued(async () => {
				const prepared = await beforeSnapshot?.()
				if (prepared instanceof Error) return prepared
				return run(this.storage)
			})
		const prepared = await beforeSnapshot?.()
		if (prepared instanceof Error) return prepared
		for (let attempt = 1; ; attempt++) {
			let failed: Result | undefined
			const result = await this.storage
				.transaction(
					async (storage) => {
						const value = await run(storage)
						if (!(value instanceof Error)) return value
						failed = value
						// Rejecting is how a storage transaction rolls back.
						throw value
					},
					{ readOnly: operation === "pull" || operation === "query" },
				)
				.catch((cause: unknown) =>
					failed !== undefined && cause === failed
						? failed
						: new TandemBackendError({ operation, cause }),
				)
			if (!(result instanceof Error)) return result
			if (
				attempt === maxTransactionAttempts ||
				!errore.findCause(result, TandemStorageConflictError)
			)
				return result
			// Immediate retries of writers to one hot row collide again; random
			// waits that grow per attempt spread them out.
			await new Promise((resolve) =>
				setTimeout(resolve, Math.random() * 2 ** attempt),
			)
		}
	}

	/** Tells the engine about a commit, after it is durable. */
	private async announce(
		collections: CollectionName<Schema>[] | undefined,
		pusher: ClientId | undefined,
	) {
		if (!collections) return
		// The commit stands either way; a client that misses a poke catches up
		// on its fallback pull.
		await this.engine?.commit(collections, pusher).catch(reportEngineFailure)
	}

	async query<Query extends RelationalQuery<Schema, Relations>>(
		query: Query,
	): Promise<RelationalQueryResult<Schema, Relations, Query>> {
		// One snapshot, so a query never sees part of a concurrent commit.
		const result = await this.atomically(
			(db) =>
				this.runQuery(
					db as unknown as AsyncTupleDatabaseClient<
						SchemaToTupleSchema<Schema>
					>,
					query,
				),
			"query",
		)
		if (result instanceof Error) throw result
		return result
	}

	async close(): Promise<void> {
		this.views.clear()

		const result = await this.storage
			.close()
			.catch((cause) => new TandemBackendError({ operation: "close", cause }))
		if (result instanceof Error) throw result
	}

	private runQuery<Query extends RelationalQuery<Schema, Relations>>(
		db: ReadOnlyAsyncTupleDatabaseClientApi<SchemaToTupleSchema<Schema>>,
		query: Query,
	): Promise<
		TandemBackendError | RelationalQueryResult<Schema, Relations, Query>
	> {
		return executeQueryAsync<Schema, Relations, Query>(
			db,
			this.relations,
			query,
		).catch((cause) => new TandemBackendError({ operation: "query", cause }))
	}

	private async applyPush(
		clientId: ClientId,
		mutations: Mutation<Schema>[],
		{
			context,
			allowOps = this.mutators === undefined,
		}: TandemBackendPushOptions<RequestContext>,
	): Promise<
		| TandemBackendError
		| RemoteInvalidRequestError
		| RemoteMutationGapError
		| { ok: true; rejected?: MutationRejection[] }
	> {
		const rejected: MutationRejection[] = []
		for (const mutation of mutations) {
			const applied = await this.atomically(
				(db) => this.applyMutation(db, clientId, mutation, context, allowOps),
				"push",
			)
			if (applied instanceof Error) return applied
			if ("error" in applied) return applied
			if (applied.rejection) rejected.push(applied.rejection)
			await this.announce(applied.collections, clientId)
			if (applied.afterCommit) this.runEffect(applied.afterCommit)
		}
		return { ok: true, ...(rejected.length ? { rejected } : {}) }
	}

	/**
	 * Applies one mutation in db's transaction: reads the client's
	 * acknowledgement, skips a mutation it already covers, and commits the
	 * mutation's writes with the new acknowledgement.
	 */
	private async applyMutation(
		db: TupleClient<Schema>,
		clientId: ClientId,
		mutation: Mutation<Schema>,
		context: RequestContext | undefined,
		allowOps: boolean,
	): Promise<
		| TandemBackendError
		| RemoteInvalidRequestError
		| RemoteMutationGapError
		| AppliedMutation<Schema>
	> {
		const lastMutationId = await this.readLastMutationId(db, clientId, "push")
		if (lastMutationId instanceof Error) return lastMutationId
		if (mutation.id <= lastMutationId) return {}
		if (mutation.id !== lastMutationId + 1) {
			return {
				error: "mutation-gap",
				expectedMutationId: lastMutationId + 1,
				receivedMutationId: mutation.id,
			}
		}
		if (mutation.mutator)
			return this.applyMutator(
				db,
				clientId,
				mutation.id,
				mutation.mutator,
				context,
			)
		if (!allowOps)
			return this.reject(
				db,
				clientId,
				mutation.id,
				"This server accepts only named mutations",
			)

		const { tupleTx, transaction, acknowledge } = this.pushTransaction(
			db,
			clientId,
		)
		for (const operation of mutation.ops) {
			const staged = await applyMutationOperation(transaction, operation)
			if (staged !== undefined) {
				await tupleTx.cancel().catch(() => undefined)
				return staged
			}
		}
		const acknowledged = acknowledge(mutation.id)
		if (acknowledged instanceof Error) {
			await tupleTx.cancel().catch(() => undefined)
			return acknowledged
		}
		const collections = await this.commitTupleTransaction(tupleTx, "push")
		if (collections instanceof Error) return collections
		return { collections }
	}

	/**
	 * Runs a named mutation and commits its writes with the client's
	 * acknowledgement. A refusal is acknowledged with no effect and returned;
	 * a storage failure is returned as an error so the client retries.
	 */
	private async applyMutator(
		db: TupleClient<Schema>,
		clientId: ClientId,
		mutationId: MutationId,
		call: MutatorCall,
		request: RequestContext | undefined,
	): Promise<TandemBackendError | AppliedMutation<Schema>> {
		const definition = this.registered(call.name, request)
		if (definition instanceof Error)
			return this.reject(db, clientId, mutationId, definition.message)
		if (!definition)
			return this.reject(
				db,
				clientId,
				mutationId,
				`Unknown mutator ${call.name}`,
			)
		const args = await validateMutatorArgs(
			call.name,
			definition.args,
			call.args,
		)
		if (args instanceof Error)
			return this.reject(db, clientId, mutationId, args.message)

		const { tupleTx, transaction, acknowledge } = this.pushTransaction(
			db,
			clientId,
		)
		const context: ServerMutatorContext = {
			location: "server",
			source: "client",
			clientId,
			mutationId,
		}
		// Authorization reads the same transaction before any shared writes commit.
		const ran = await Promise.resolve()
			.then(async () => {
				const authorized = await definition.authorize?.(
					transaction,
					args,
					context,
				)
				if (authorized instanceof Error) return authorized
				return definition.run(transaction, args, context)
			})
			.catch(
				(cause: unknown) => new MutatorRunError({ mutator: call.name, cause }),
			)
		if (ran instanceof Error) {
			const cancelled = await tupleTx
				.cancel()
				.catch((cause) => new TandemBackendError({ operation: "push", cause }))
			if (cancelled instanceof Error) return cancelled
			// A storage failure is not a refusal; leave the mutation pending.
			const cause = ran instanceof MutatorRunError ? ran.cause : ran
			if (isStorageFailure(cause))
				return new TandemBackendError({ operation: "push", cause })
			return this.reject(db, clientId, mutationId, rejectionMessage(cause))
		}
		const acknowledged = acknowledge(mutationId)
		if (acknowledged instanceof Error) {
			await tupleTx.cancel().catch(() => undefined)
			return acknowledged
		}
		const collections = await this.commitTupleTransaction(tupleTx, "push")
		if (collections instanceof Error) return collections
		return {
			collections,
			...(definition.afterCommit && {
				afterCommit: () => definition.afterCommit!(args, context),
			}),
		}
	}

	/** Acknowledges a mutation without applying it, so it never blocks the client. */
	private async reject(
		db: TupleClient<Schema>,
		clientId: ClientId,
		mutationId: MutationId,
		message: string,
	): Promise<TandemBackendError | AppliedMutation<Schema>> {
		const { tupleTx, acknowledge } = this.pushTransaction(db, clientId)
		const acknowledged = acknowledge(mutationId)
		if (acknowledged instanceof Error) {
			await tupleTx.cancel().catch(() => undefined)
			return acknowledged
		}
		// The pusher is poked even without record changes, so it pulls the rollback.
		const collections = await this.commitTupleTransaction(tupleTx, "push")
		if (collections instanceof Error) return collections
		return { collections, rejection: { id: mutationId, message } }
	}

	private pushTransaction(db: TupleClient<Schema>, clientId: ClientId) {
		const tupleTx = db.transact(this.rng?.randomId())
		const transaction = new TandemBackendTransaction(tupleTx, this.relations)
		// Narrow before selecting the namespace: tuple-database cannot resolve
		// subspace types through the generic application-record union.
		const clientTx = (
			tupleTx as unknown as AsyncTupleRootTransactionApi<TandemClientAckTuple>
		).subspace(["client"])
		const acknowledge = (mutationId: MutationId) => {
			const staged = errore.try(() =>
				clientTx.set([clientId], { lastMutationId: mutationId }),
			)
			return staged instanceof Error
				? new TandemBackendError({ operation: "push", cause: staged })
				: undefined
		}
		return { tupleTx, transaction, acknowledge }
	}

	private runEffect(effect: () => unknown) {
		const report = (cause: unknown) =>
			console.error(new TandemBackendError({ operation: "after", cause }))
		// Effects are consumer code; their failures cannot undo the commit.
		const result = errore.try(effect)
		if (result instanceof Error) return report(result)
		if (result instanceof Promise) void result.catch(report)
	}

	private async readLastMutationId(
		db: TupleClient<Schema>,
		clientId: ClientId,
		operation: "push" | "pull",
	) {
		const metadata = (
			db as unknown as AsyncTupleDatabaseClient<TandemClientAckTuple>
		).subspace(["client"])
		const client = await metadata
			.get([clientId])
			.catch((cause) => new TandemBackendError({ operation, cause }))
		if (client instanceof Error) return client
		return client?.lastMutationId ?? tag<MutationId>(0)
	}

	private async readPull(
		args: Parameters<RemoteApi<Schema>["pull"]>[0],
	): Promise<
		TandemBackendError | Awaited<ReturnType<RemoteApi<Schema>["pull"]>>
	> {
		const { clientId, cookie, scanWindow } = args
		const serializable = errore.try(() => JSON.stringify(scanWindow))
		if (serializable instanceof Error)
			return {
				error: "invalid-request",
				message: "Scan window must be serializable",
			}
		// The acknowledgement and records come from one snapshot, so a pull
		// never sees a mutation's acknowledgement without its writes.
		const read = await this.atomically(
			async (db) => {
				const lastMutationId = await this.readLastMutationId(
					db,
					clientId,
					"pull",
				)
				if (lastMutationId instanceof Error) return lastMutationId
				const records = await executeScanWindowAsync<Schema, Relations>(
					db as unknown as AsyncTupleDatabaseClient<
						SchemaToTupleSchema<Schema>
					>,
					this.relations,
					scanWindow,
				).catch((cause) => new TandemBackendError({ operation: "pull", cause }))
				if (records instanceof InvalidScanWindowError) return records
				if (records instanceof Error) return records
				return { lastMutationId, records }
			},
			"pull",
			() =>
				// Register before opening the storage transaction so adapters that
				// take their snapshot on begin still poke for concurrent commits.
				this.engine
					?.setWindow(clientId, scanWindow)
					.then(() => undefined)
					.catch(
						(cause) => new TandemBackendError({ operation: "pull", cause }),
					) ?? Promise.resolve(undefined),
		)
		if (read instanceof InvalidScanWindowError)
			return { error: "invalid-request", message: read.message }
		if (read instanceof Error) return read
		const { lastMutationId, records } = read

		// Views are a cache keyed by cookie: a cookie this instance did not
		// issue, as after a pull to another instance, gets every record.
		const current = this.views.get(clientId)
		const previous =
			cookie !== undefined && cookie === current?.cookie
				? current.records
				: undefined
		const view = new Map<string, ViewRecord<Schema>>()
		const set: typeof records = []
		for (const record of records) {
			const key = scanWindowRecordToKey(record)
			const id = recordId(key)
			const fingerprint = recordFingerprint(record.value)
			view.set(id, { key, fingerprint })
			const sent = previous?.get(id)?.fingerprint
			// A record the view lacked, or whose value changed, goes in the patch.
			if (sent === undefined || sent !== fingerprint) set.push(record)
		}
		const remove: PatchRemoveOp<Schema>[] = previous
			? [...previous].filter(([id]) => !view.has(id)).map(([, { key }]) => key)
			: []
		const nextCookie = tag<Cookie>(this.rng?.randomId() ?? crypto.randomUUID())
		this.views.set(clientId, { cookie: nextCookie, records: view })

		return {
			cookie: nextCookie,
			patch: { ...(previous ? {} : { reset: true }), set, remove },
			lastMutationId,
		}
	}

	/**
	 * Commits a tuple transaction and returns the collections it wrote, or
	 * undefined when it wrote nothing. The caller announces the commit once
	 * the storage transaction around it, if any, has committed.
	 */
	private async commitTupleTransaction(
		tupleTx: AsyncTupleRootTransactionApi<TandemStorageTuple<Schema>>,
		operation: "push" | "commit",
	): Promise<TandemBackendError | CollectionName<Schema>[] | undefined> {
		const { set, remove } = tupleTx.writes
		const hasWrites = set.length > 0 || remove.length > 0
		const committed = await tupleTx
			.commit()
			.catch((cause) => new TandemBackendError({ operation, cause }))
		if (committed instanceof Error) return committed
		if (!hasWrites) return

		return [
			...new Set(
				[
					...set.filter(({ key }) => key[0] === "record").map(({ key }) => key),
					...remove.filter((key) => key[0] === "record"),
				].map((key) => key[1] as CollectionName<Schema>),
			),
		]
	}
}
