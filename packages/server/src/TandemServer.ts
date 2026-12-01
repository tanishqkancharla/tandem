import type {
	AnyMutators,
	AnyRelations,
	AnySchema,
	ClientApi,
	RelationalQuery,
	RelationalQueryResult,
	RemoteApi,
} from "@tanishqkancharla/tandem-core"
import {
	TandemBackend,
	type TandemBackendArgs,
	type TandemBackendPushOptions,
	type TandemBackendSubscriptionOptions,
	type TandemBackendTransaction,
} from "@tanishqkancharla/tandem-backend"
import { TandemSyncEngine } from "@tanishqkancharla/tandem-sync"

export type TandemServerArgs<
	Schema extends AnySchema,
	Relations extends AnyRelations<Schema>,
	Mutators extends AnyMutators<Schema> = {},
	RequestContext = unknown,
> = Omit<
	TandemBackendArgs<Schema, Relations, Mutators, RequestContext>,
	"engine"
>

/**
 * A backend and a sync engine in one long-lived process. Clients in the same
 * process can use it as their remote; across a network, route push and pull
 * to `backend` and event streams to `engine`.
 */
export class TandemServer<
	Schema extends AnySchema,
	Relations extends AnyRelations<Schema>,
	Mutators extends AnyMutators<Schema> = {},
	RequestContext = unknown,
> implements RemoteApi<Schema> {
	readonly engine: TandemSyncEngine<Schema, Relations>
	readonly backend: TandemBackend<Schema, Relations, Mutators, RequestContext>

	constructor(
		args: TandemServerArgs<Schema, Relations, Mutators, RequestContext>,
	) {
		this.engine = new TandemSyncEngine<Schema, Relations>({
			relations: args.relations,
			// The backend's pull diffs live as long as the client's connections.
			onDisconnect: (clientId) => this.backend.forget(clientId),
		})
		this.backend = new TandemBackend({ ...args, engine: this.engine })
	}

	/** Server-owned named calls. */
	get mutate() {
		return this.backend.mutate
	}

	transact(): TandemBackendTransaction<Schema, Relations> {
		return this.backend.transact()
	}

	commit(transaction: TandemBackendTransaction<Schema, Relations>) {
		return this.backend.commit(transaction)
	}

	query<Query extends RelationalQuery<Schema, Relations>>(
		query: Query,
	): Promise<RelationalQueryResult<Schema, Relations, Query>> {
		return this.backend.query(query)
	}

	subscribe<Query extends RelationalQuery<Schema, Relations>>(
		query: Query,
		callback: (result: RelationalQueryResult<Schema, Relations, Query>) => void,
		options?: TandemBackendSubscriptionOptions,
	) {
		return this.backend.subscribe(query, callback, options)
	}

	connect = (api: ClientApi) => {
		const disconnect = this.engine.connect(api)
		return Promise.resolve(() => {
			disconnect()
			return Promise.resolve()
		})
	}

	push = (
		args: Parameters<RemoteApi<Schema>["push"]>[0],
		options?: TandemBackendPushOptions<RequestContext>,
	) => this.backend.push(args, options)

	pull: RemoteApi<Schema>["pull"] = (args) => this.backend.pull(args)

	async close(): Promise<void> {
		this.engine.close()
		await this.backend.close()
	}
}
