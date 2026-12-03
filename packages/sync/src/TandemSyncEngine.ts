import type {
	AnyRelations,
	AnySchema,
	ClientApi,
	ClientId,
	CollectionName,
	ScanWindow,
} from "@tanishqkancharla/tandem-core"
import { scanWindowDependencies } from "@tanishqkancharla/tandem-core/internal"
import type { ScanWindowDependencies } from "@tanishqkancharla/tandem-core/internal"
import * as errore from "errore"

/** What a backend tells the sync engine. Each call carries only JSON values. */
export interface TandemSyncEngineApi<Schema extends AnySchema = AnySchema> {
	/** After each pull: the window the client now reads. */
	setWindow(clientId: ClientId, window: ScanWindow<Schema>): Promise<void>
	/**
	 * After each commit: the collections it wrote or removed records in, and
	 * the client that pushed it, or undefined for a commit server code made.
	 */
	commit(
		collections: CollectionName<Schema>[],
		pusher: ClientId | undefined,
	): Promise<void>
	/** Storage changed outside the backend's commits, so any client may be affected. */
	invalidateAll(): Promise<void>
}

export type TandemSyncEngineArgs<
	Schema extends AnySchema,
	Relations extends AnyRelations<Schema>,
> = {
	relations: Relations
	/** Called when a client's last connection closes. */
	onDisconnect?: (clientId: ClientId) => void
}

class TandemSyncEngineError extends errore.createTaggedError({
	name: "TandemSyncEngineError",
	message: "Tandem sync engine $operation failed",
}) {}

type EngineClient<Schema extends AnySchema> = {
	// Reconnects and tabs sharing a client identity can overlap connections.
	pokes: Set<ClientApi["poke"]>
	/**
	 * What the latest window reads. Commits outside its collections do not
	 * poke the client; undefined until a window arrives while connected.
	 */
	dependencies?: ScanWindowDependencies<Schema>
}

/**
 * Holds client connections and decides whom to poke. It needs no storage:
 * the backend sends each pull's window and each commit's collections.
 */
export class TandemSyncEngine<
	Schema extends AnySchema,
	Relations extends AnyRelations<Schema>,
> implements TandemSyncEngineApi<Schema> {
	private readonly relations: Relations
	private readonly onDisconnect?: (clientId: ClientId) => void
	private readonly clients = new Map<ClientId, EngineClient<Schema>>()

	constructor(args: TandemSyncEngineArgs<Schema, Relations>) {
		this.relations = args.relations
		this.onDisconnect = args.onDisconnect
	}

	/** Registers a connection for pokes. The returned function unregisters it. */
	connect({ clientId, poke }: ClientApi): () => void {
		// Wrap so each connection unregisters only itself, even if callers reuse a callback.
		const connection: ClientApi["poke"] = () => poke()
		const client = this.clients.get(clientId) ?? { pokes: new Set() }
		this.clients.set(clientId, client)
		client.pokes.add(connection)

		return () => {
			// After close() or a full disconnect, this entry is no longer current.
			if (this.clients.get(clientId) !== client) return
			if (!client.pokes.delete(connection) || client.pokes.size > 0) return
			// Forget the window with the last connection.
			this.clients.delete(clientId)
			this.onDisconnect?.(clientId)
		}
	}

	setWindow(clientId: ClientId, window: ScanWindow<Schema>): Promise<void> {
		// Only a connected client has a window. A pull that finishes after the
		// last connection closed must not record one for a later reconnect.
		const client = this.clients.get(clientId)
		if (!client) return Promise.resolve()
		const dependencies = scanWindowDependencies(window, this.relations)
		// The backend sets the window before its pull validates it; an invalid
		// window pokes on every commit, as before a client's first pull.
		client.dependencies =
			dependencies instanceof Error ? undefined : dependencies
		return Promise.resolve()
	}

	/**
	 * Pokes each client whose window reads a collection the commit wrote, and
	 * the pusher, so it pulls its acknowledgement. No query runs: the pull the
	 * poke starts decides what changed in the view.
	 */
	commit(
		collections: CollectionName<Schema>[],
		pusher: ClientId | undefined,
	): Promise<void> {
		for (const [clientId, client] of this.clients) {
			// Before its first pull the engine does not know what the client reads.
			const dependencies = client.dependencies
			const affected =
				clientId === pusher ||
				!dependencies ||
				collections.some((collection) =>
					dependencies.collections.has(collection),
				)
			if (affected) this.poke(client)
		}
		return Promise.resolve()
	}

	invalidateAll(): Promise<void> {
		for (const client of this.clients.values()) this.poke(client)
		return Promise.resolve()
	}

	/** Drops every connection without calling `onDisconnect`. */
	close() {
		this.clients.clear()
	}

	private poke(client: EngineClient<Schema>) {
		for (const poke of client.pokes) {
			const result = errore.try(() => poke())
			if (result instanceof Error) {
				console.error(
					new TandemSyncEngineError({ operation: "poke", cause: result }),
				)
			}
		}
	}
}
