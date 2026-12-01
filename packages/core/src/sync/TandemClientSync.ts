import * as errore from "errore"
import type { Database } from "../Database.js"
import type { EncodedQuery, ScanWindow } from "../query/Query.js"
import type { AnySchema, CollectionName } from "../schema/Schema.js"
import type {
	Mutation,
	MutationId,
	Transaction,
} from "../transaction/Transaction.js"
import { MutationRejectedError, type MutatorCall } from "../mutator/Mutator.js"
import type { LoggerApi } from "../utils/Logger.js"
import { randomId, type RngApi } from "../utils/randomId.js"
import { TaskQueue } from "../utils/TaskQueue.js"
import { Timer, type TimerApi } from "../utils/Timer.js"
import { tag } from "../utils/typeUtils.js"
import type {
	AsyncUnsubscribe,
	Tagged,
	Unsubscribe,
} from "../utils/typeUtils.js"

export type ClientId = Tagged<"ClientId", string>
export type Cookie = Tagged<"Cookie", number | string>

/** Expected failures are protocol data, not Error instances requiring revival. */
export type RemoteUnavailableError = { error: "unavailable"; message: string }
export type RemoteInvalidRequestError = {
	error: "invalid-request"
	message: string
}
export type RemoteMutationGapError = {
	error: "mutation-gap"
	expectedMutationId: number
	receivedMutationId: number
}
export type RemoteRequestError =
	| RemoteUnavailableError
	| RemoteInvalidRequestError
/**
 * A mutation the server acknowledged with no effect because it refused it.
 * The client's next pull rolls back its optimistic writes.
 */
export type MutationRejection = { id: MutationId; message: string }
export type PushResponse =
	| { ok: true; rejected?: MutationRejection[] }
	| RemoteRequestError
	| RemoteMutationGapError
export type PullResponse<Schema extends AnySchema> = {
	cookie: Cookie
	patch: Patch<Schema>
	/** The last processed mutation, or 0 before any were applied. */
	lastMutationId: MutationId
}

class RemoteResponseError extends errore.createTaggedError({
	name: "RemoteResponseError",
	message: "Remote $operation failed",
}) {}

export type ClientApi = {
	clientId: ClientId
	/**
	 * Asks the client to pull. Settles when a pull that started after the poke
	 * has finished. Never rejects.
	 */
	poke: () => Promise<void>
}

export type RemoteApi<Schema extends AnySchema> = {
	connect(api: ClientApi): Promise<AsyncUnsubscribe | RemoteRequestError>
	push(args: {
		mutations: Mutation<Schema>[]
		clientId: ClientId
	}): Promise<PushResponse>
	pull(args: {
		clientId: ClientId
		cookie?: Cookie
		scanWindow: ScanWindow<Schema>
	}): Promise<PullResponse<Schema> | RemoteRequestError>
}

export type PatchSetOp<Schema extends AnySchema> = {
	[Collection in CollectionName<Schema>]: {
		collection: Collection
		value: Schema[Collection]
	}
}[CollectionName<Schema>]

export type PatchRemoveOp<Schema extends AnySchema> = {
	[Collection in CollectionName<Schema>]: {
		collection: Collection
		id: Schema[Collection]["id"]
	}
}[CollectionName<Schema>]

export type Patch<Schema extends AnySchema = AnySchema> = {
	/** Replace the confirmed replica with this snapshot before replaying pending writes. */
	reset?: boolean
	set?: PatchSetOp<Schema>[]
	remove?: PatchRemoveOp<Schema>[]
}

export namespace PatchApi {
	export function toString<Schema extends AnySchema>(
		patch: Patch<Schema>,
	): string {
		return `Patch {\n${
			patch.set
				?.map(
					(op) =>
						`  set ${op.collection}.${op.value.id} = ${JSON.stringify(op.value)}`,
				)
				.join("\n") ?? ""
		}\n${patch.remove?.map((op) => `  remove ${op.collection}.${op.id}`).join("\n") ?? ""}}`
	}
}

export type TandemClientSyncArgs<Schema extends AnySchema> = {
	remote: TandemClientSync<Schema>["remote"]
	db: TandemClientSync<Schema>["db"]
	autoConnect?: boolean
	logger: TandemClientSync<Schema>["logger"]
	syncInterval: number | TimerApi
	rng?: RngApi
}

export class TandemClientSync<Schema extends AnySchema> {
	private syncQueue: TaskQueue<"pull" | "push">
	private readonly db: Database<Schema>
	private readonly remote: RemoteApi<Schema>
	private readonly logger: LoggerApi
	private readonly rng: RngApi

	private disconnectFromRemote?: AsyncUnsubscribe
	/**
	 * Commits waiting on the push that carries them, with any rejection it
	 * reported. Keyed by client and mutation, since clear() restarts mutation IDs.
	 */
	private readonly rejections = new Map<string, MutationRejection | undefined>()
	// Advances on disconnect so a connect still in flight unregisters when it resolves.
	private connectionGeneration = 0
	/**
	 * Active subscriptions by handle. Identical queries keep separate entries,
	 * so destroying one leaves the others subscribed.
	 */
	private readonly subscriptions = new Set<{ query: EncodedQuery<Schema> }>()

	get clientId(): ClientId {
		return this.db.replica.clientId
	}

	constructor(args: TandemClientSyncArgs<Schema>) {
		this.logger = args.logger
		this.remote = args.remote
		this.db = args.db
		this.rng = args.rng ?? { randomId }
		const timer =
			typeof args.syncInterval === "number"
				? new Timer({ interval: args.syncInterval })
				: args.syncInterval

		this.syncQueue = new TaskQueue(
			{
				pull: async () => {
					const result = await this.pullFromRemote()
					if (result instanceof Error) throw result
				},
				push: async () => {
					const result = await this.push()
					if (result instanceof Error) throw result
				},
			},
			timer,
		)

		if (args.autoConnect) {
			this.connect().catch((error) => {
				// TODO: disconnect and operate in offline mode
				this.logger.error({ message: "error connecting to remote", error })
			})
		}
	}

	async connect(): Promise<AsyncUnsubscribe> {
		const connected = await this.connectToRemote()
		if (connected instanceof Error) throw connected
		await this.queuePull()
		if (this.db.outbox.scan({ limit: 1 }).length) {
			await this.syncQueue.enqueue("push")
		}
		return () => this.disconnect()
	}

	private async connectToRemote() {
		this.logger.info({ message: "connecting to remote" })
		const generation = this.connectionGeneration
		if (!this.db.isReady) await this.db.ready
		// Clear can rotate identity during either await; connect the new durable session instead.
		for (;;) {
			const clientId = this.clientId
			const checkpoint = await this.db.persistClientStorage()
			if (checkpoint instanceof Error) return checkpoint
			if (clientId !== this.clientId) continue
			const unsubscribe = await this.remote.connect({
				clientId,
				poke: () => {
					if (clientId !== this.clientId) return Promise.resolve()
					this.logger.info({ message: "received poke from remote" })
					return this.queuePull().catch((error) => {
						this.logger.error({ message: "error pulling from remote", error })
					})
				},
			})
			if (typeof unsubscribe !== "function") {
				return new RemoteResponseError({
					operation: "connect",
					cause: unsubscribe,
				})
			}
			if (generation !== this.connectionGeneration) {
				await unsubscribe()
				return
			}
			if (clientId !== this.clientId) {
				await unsubscribe()
				continue
			}
			// Overlapping connect calls keep only the newest registration.
			const previous = this.disconnectFromRemote
			this.disconnectFromRemote = unsubscribe
			await previous?.()

			this.logger.info({ message: "connected to remote" })
			return
		}
	}

	async disconnect() {
		this.logger.info({ message: "disconnecting from remote" })
		this.connectionGeneration += 1
		const unsubscribe = this.disconnectFromRemote
		this.disconnectFromRemote = undefined
		await unsubscribe?.()
	}

	/**
	 * Adds a query to the window the next pull sends. Adding or removing one
	 * queues a pull, which replaces the server's view with the current list.
	 */
	subscribe(query: EncodedQuery<Schema>): Unsubscribe {
		this.logger.info({ message: "subscribing to query", query })
		const subscription = { query }
		this.subscriptions.add(subscription)
		this.queueWindowPull()

		return () => {
			// A second call must not remove another subscription.
			if (!this.subscriptions.delete(subscription)) return
			this.logger.info({ message: "unsubscribing from query", query })
			this.queueWindowPull()
		}
	}

	/** The queries the next pull sends, one copy of each. */
	private get scanWindow(): ScanWindow<Schema> {
		const queries = new Map<string, EncodedQuery<Schema>>()
		for (const { query } of this.subscriptions)
			queries.set(JSON.stringify(query), query)
		return [...queries.values()]
	}

	private queueWindowPull() {
		void this.queuePull().catch((error) => {
			this.logger.error({ message: "error pulling from remote", error })
		})
	}

	queuePull(): Promise<void> {
		this.logger.info({ message: "queueing pull" })
		return this.syncQueue.enqueue("pull").then(() => {
			this.logger.info({ message: "pull finished" })
		})
	}

	private async pullFromRemote() {
		if (!this.disconnectFromRemote) {
			return
		}

		this.logger.info({ message: "pulling from remote" })
		const clientId = this.clientId
		const response = await this.remote.pull({
			clientId,
			cookie: this.db.replica.cookie,
			scanWindow: this.scanWindow,
		})
		// A response from before clear() must not acknowledge the new session.
		if (clientId !== this.clientId) return
		// A response that arrives after disconnect is dropped; the next connect pulls again.
		if (!this.disconnectFromRemote) return
		if ("error" in response) {
			return new RemoteResponseError({ operation: "pull", cause: response })
		}
		const { cookie, patch, lastMutationId } = response

		this.logger.info({
			message: "pulled from remote",
			cookie,
			lastMutationId,
			patch: PatchApi.toString(patch),
		})

		this.db.applyPull(response)
		return this.db.persistClientStorage()
	}

	/** Resolves after the push that carries the mutation; rejects on refusal. */
	commit(
		transaction: Transaction<Schema>,
		mutator?: MutatorCall,
		forwarded?: { clientId: ClientId; mutationId: MutationId },
	): Promise<void> {
		const clientId = this.clientId
		const id = this.db.commitMutation(transaction, mutator, forwarded)
		const waiting = JSON.stringify([clientId, id])
		this.rejections.set(waiting, undefined)
		const pendingCheckpoint = this.db.persistClientStorage()
		const pushed = pendingCheckpoint
			? pendingCheckpoint.then((checkpoint) => {
					if (checkpoint instanceof Error) throw checkpoint
					if (clientId !== this.clientId) return
					this.logger.info({ message: "queueing push" })
					return this.syncQueue.enqueue("push")
				})
			: this.syncQueue.enqueue("push")
		return pushed.then(
			() => {
				const rejection = this.rejections.get(waiting)
				this.rejections.delete(waiting)
				if (rejection)
					throw new MutationRejectedError({
						mutationId: id,
						reason: rejection.message,
					})
			},
			(error: unknown) => {
				this.rejections.delete(waiting)
				throw error
			},
		)
	}

	/** Push pending mutations without waiting for another commit. */
	queuePush(): Promise<void> {
		return this.syncQueue.enqueue("push")
	}

	private async push() {
		const clientId = this.clientId
		const mutations = this.db.outbox.scan().map(({ key, value }) => {
			const mutator = this.db.mutators.get(key)
			// The server computes a named mutation's writes; the recorded ones replay locally.
			return mutator
				? { id: key[0], ops: [], mutator }
				: { id: key[0], ops: value }
		})
		if (!mutations.length) return

		// A queued push can capture mutations newer than the commit that requested it.
		const checkpoint = await this.db.flushClientStorage()
		if (checkpoint instanceof Error) return checkpoint
		if (clientId !== this.clientId) return
		if (!this.disconnectFromRemote) {
			this.logger.info({ message: "skipping push while disconnected" })
			return
		}

		const response = await this.remote.push({
			mutations,
			clientId,
		})
		if ("error" in response) {
			return new RemoteResponseError({ operation: "push", cause: response })
		}
		for (const rejection of response.rejected ?? []) {
			this.logger.warn({ message: "server rejected mutation", rejection })
			const waiting = JSON.stringify([clientId, rejection.id])
			if (this.rejections.has(waiting)) this.rejections.set(waiting, rejection)
		}
	}

	async clear() {
		const unsubscribe = this.disconnectFromRemote
		this.disconnectFromRemote = undefined
		const [checkpoint] = await Promise.all([
			this.db.clear(tag<ClientId>(this.rng.randomId())),
			unsubscribe?.(),
		])
		if (checkpoint instanceof Error) throw checkpoint
		// Preserve connection state, but leave the database empty until a later pull.
		if (!unsubscribe) return
		const connected = await this.connectToRemote()
		if (connected instanceof Error) throw connected
	}
}
