# Server

`TandemServer` from `@tanishqkancharla/tandem-server` is a server-side Tandem database. Clients sync against it through your application transport. Server code can also query and mutate records directly.

## Create a server

`TandemServer` takes the same runtime schema and relations as the client, plus a storage adapter. `relations` is required on the server; pass `{}` when you define none.

```ts
import {
	TandemServer,
	TandemServerJsonFileStorage,
} from "@tanishqkancharla/tandem-server"
import { schema, type TodoSchema } from "./schema"

const server = new TandemServer({
	schema,
	relations: {},
	storage: new TandemServerJsonFileStorage<TodoSchema>({
		filePath: "./data/tandem.json",
	}),
})
```

Call `server.close()` on shutdown to close storage.

A `TandemServer` is two pieces in one process. `server.backend`, a `TandemBackend` from `@tanishqkancharla/tandem-backend`, runs mutators, pulls, and queries against storage. `server.engine`, a `TandemSyncEngine` from `@tanishqkancharla/tandem-sync`, holds client connections and decides whom to poke. The backend tells the engine each pull's window and the collections each commit wrote; the engine needs no storage. `@tanishqkancharla/tandem-server` re-exports both packages, and the server's own methods call the backend, except `connect`, which calls the engine.

To run the pieces yourself, build the engine first, give it to the backend, and free the backend's per-client memory when a client's last connection closes:

```ts
const engine = new TandemSyncEngine({
	relations,
	onDisconnect: (clientId) => backend.forget(clientId),
})
const backend = new TandemBackend({ schema, relations, storage, engine })
// The backend calls engine.setWindow(clientId, window) after each pull, and
// engine.commit(collections, pusher) after each commit, with pusher undefined for server code.
```

Register shared mutators once in the constructor with `mutators`; optional `hooks` add server-only authorization and post-commit work. `server.mutate.name(args)` retains each registered mutation's argument type. Pass authenticated request context to `server.push(request, { context })`; the server calls the hooks factory with it for each named call in that push. See [Mutations](mutations.md) for definitions, hooks, and completion behavior.

See [Permissions](permissions.md) before exposing sync to users. Mutation hooks authorize named writes; your application must also enforce read access and authorize live connections.

## Connect clients

`TandemServer` exposes `connect`, `push`, and `pull` for client sync. Clients in the same process can use the server as their `remote` directly:

```ts
const client = new TandemClient({ schema, remote: server })
```

Across a network, the client's `remote` is a transport that forwards `push` and `pull` to the server and calls `poke` when there may be new data. The [Quickstart](quickstart.md#5-add-a-server) shows a minimal HTTP transport, and [Add Tandem to an existing API server](existing-api-server.md) shows how to mount those routes in your backend.

After every commit that writes data, the server pokes each connected client whose queries read a collection the commit changed, including collections reached through relation includes. It runs no query to decide: the pull the poke starts compares the client's view with storage. A client's queries are those of its latest pull made while connected, so a client that has not pulled yet gets a poke for every commit. The client whose push made the commit always gets a poke, so its pull acknowledges the mutation. Pokes for other records of the same collection are expected; the pull then sends nothing new.

A poke carries no data, so streamed text, such as an [agent reply](agent-chat.md), reaches viewers through the pulls its commits' pokes start. Pokes that reach a client while its pull runs share one follow-up pull, so a reply streamed token by token costs each viewer at most one pull per round trip, and each pull resends the whole record.

Each pull reads the whole window from storage, but the patch carries only what the client lacks. The server remembers, per client, the records its latest pull put in the view and a SHA-256 fingerprint of each one's contents. A pull that returns that pull's cookie gets the records that are new to the view or whose contents changed, and removals for records no query still covers; a pull with nothing new returns an empty patch with its acknowledgement. A pull without a recognized cookie, such as the first one, a retry after a lost response, or any pull after a server restart, gets every record with `reset`. The memory cost is one key and one 64-character fingerprint per record per client; the server keeps no record contents. `TandemServer` frees this memory when a client's last connection closes, through `backend.forget`, so a client that pulls without ever connecting keeps it until the server restarts. Writes made directly in storage show up in the next pull, because it reads and fingerprints every record again. Values without a canonical form, such as class instances other than `Date`, `Map`, `Set`, and `Uint8Array`, are resent on every pull.

`createTandemEventStreamResponse({ engine: server.engine, clientId, signal })` serves those pokes to browsers as server-sent events, and `connectTandemEventSource` from `@tanishqkancharla/tandem-core` turns them back into `poke` calls. A poke event has empty data, and a stream whose reader falls behind keeps one pending poke. The stream sends `ready` after it registers, so the client pulls once per connection and catches writes it missed while disconnected. It also sends a keep-alive comment every 15 seconds and closes when the request aborts or the body is cancelled. Open streams keep an HTTP server from closing, so combine the request signal with a shutdown signal, as [`examples/todo`](https://github.com/tanishqkancharla/tandem/blob/main/examples/todo/apps/server/src/app.ts) does. The [Quickstart](quickstart.md#5-add-a-server) shows both sides.

## Collection codecs

A collection codec converts records between runtime values, such as `Date`, and JSON-safe values. `partialObject` builds one from field codecs such as `string`, `date`, `literal`, and `oneOf`, or your own from `codec`:

```ts
import {
	collection,
	date,
	defineSchema,
	partialObject,
	string,
} from "@tanishqkancharla/tandem-core"

const schema = defineSchema({
	events: collection({
		codec: partialObject({ id: string, title: string, startsAt: date }),
	}),
})
```

Tandem applies collection codecs in IndexedDB client storage, between tabs, and in the transport codecs below. Pull responses carry runtime records, and Tandem has no pull codec yet. Keep synced fields JSON-native, or encode `patch.set` values with the collection codec in your transport and decode them in the client's remote.

## Transport codecs

The sync methods carry runtime values. Use `MutationApi.codec(schema)` when a transport serializes push mutations: encode before sending JSON and decode after parsing it, before calling `server.push`. It applies each collection's codec to set values, update payloads, and record identities without changing operation order or mutation IDs.

```ts
import { MutationApi } from "@tanishqkancharla/tandem-core"

const mutationCodec = MutationApi.codec(schema)
const body = JSON.stringify({
	clientId,
	mutations: mutations.map((mutation) => mutationCodec.encode(mutation)),
})

// Server HTTP handler, after checking the request envelope:
const decoded = request.mutations.map((mutation) =>
	mutationCodec.decode(mutation),
)
await server.push({ clientId: request.clientId, mutations: decoded })
```

Decode the request's mutations before applying any of them. Return `invalid-request` if decoding fails; do not acknowledge or apply a prefix of an undecodable request. `TandemServer` does not repeat collection encoding or decoding when applying runtime operations.

Collection codecs are optional; collections without them pass their values through and require JSON-native values or transport-owned validation. This codec handles push mutations only, not pull response records, authentication, or authorization. The [todo HTTP transport](https://github.com/tanishqkancharla/tandem/blob/main/examples/todo/apps/server/src/app.ts) shows the complete request path.

## Read and write on the server

Queries use the same object shape as the client (see [Queries](queries.md)), but return promises.

```ts
const todos = await server.query({
	collection: "todos",
	where: { complete: false },
})

const { result, destroy } = await server.subscribe(
	{ collection: "todos" },
	(todos) => console.log(todos),
	{ onError: (error) => console.error(error) },
)
```

Server transactions have async reads. `set` and `remove` are sync; `update` is async because it reads the current record. Commit them through the server so connected clients get poked. `server.commit` rejects if another commit changed a record the transaction read; start a new transaction to retry.

```ts
const tx = server.transact()
const existing = await tx.get("todos", "welcome")
if (!existing) {
	tx.set("todos", {
		id: "welcome",
		text: "Build something",
		complete: false,
		createdAt: Date.now(),
	})
}
await server.commit(tx)
```

A transaction also has `list`, `scan`, `update`, `remove`, `query`, and `cancel`, which returns a promise.

`update` accepts partial assignments and awaits the current record. Reads in the same transaction see those assignments; missing records and empty payloads are no-ops. Supplied nested objects and arrays replace their entire field. Use `set` for complete replacements; updates cannot change identity or delete fields.

```ts
const tx = server.transact()
await tx.update("todos", "welcome", { complete: true })
await server.commit(tx)
```

### Append text

Define a shared named mutator that reads the record and writes its extended value. The client runs it optimistically; the server runs the same code in a transaction, or in its serialized mutation queue when storage has no transactions.

```ts
const appendReply = defineMutator(schema, {
	args: z.object({ id: z.string(), text: z.string() }),
	run: async (tx, { id, text }) => {
		const message = await tx.get("messages", id)
		if (message) tx.set("messages", { ...message, text: message.text + text })
	},
})
```

A missing record stays missing. A nullable string field can use `(message.note ?? "") + text`. The app's argument schema should reject malformed text. Concurrent named calls each read the latest committed value: the server queue runs them in order, and SQL storage reruns a call whose transaction conflicted. A raw transaction whose read went stale fails to commit instead, and you must retry it; across servers sharing a database it is not checked at all.

Each commit pokes the record's viewers, and their pulls fetch the extended record. Pending client mutations replay their recorded set operations during rebase, so an optimistic append may briefly cover newer server text until its confirming pull. The server's named mutation result is authoritative.

## Compound IDs

A record ID can be a tuple. Tandem stores its parts in order, and `scan` accepts a prefix of them.

```ts
import { collection, defineSchema } from "@tanishqkancharla/tandem-core"

type Entry = {
	id: readonly [sessionId: string, sequence: number]
	body: string
}

const schema = defineSchema({
	entries: collection<Entry>({ fields: ["id", "body"] }),
})

const tx = server.transact()
const sessionEntries = await tx.scan("entries", { prefix: ["session-1"] })
```

Client transactions support the same `scan` call.

## Storage

Storage adapters implement `TandemBackendStorageApi`:

```ts
interface TandemBackendStorageApi<Schema> {
	scan(args?: ScanStorageArgs): Promise<TandemTuple<Schema>[]>
	commit(writes: WriteOps<TandemTuple<Schema>>): Promise<void>
	close(): Promise<void>
	// Optional: run fn in one interactive transaction, so several servers can share the database.
	transaction?<T>(
		fn: (storage: TandemBackendStorageApi<Schema>) => Promise<T>,
		options: { readOnly: boolean },
	): Promise<T>
	// Optional: report external writes. Returns a synchronous unsubscribe.
	subscribe?(onChange: () => void): () => void
}
```

The [JSON file adapter](storage/json-file.md) reads stored tuples and writes the whole file on each commit. It suits development and examples.

Choose [PostgreSQL](storage/postgresql.md), [MySQL](storage/mysql.md), or [D1](storage/d1.md) for existing application tables, or use [custom storage adapters](storage/custom.md). See [Choosing storage](sql.md) for their shared mapping and limitations.

Tandem does not create or migrate application tables. See [Schema changes and client compatibility](migrations.md) for server schema changes, persisted client caches, and older offline clients.

## Limitations

- Records and acknowledged mutation IDs persist when the storage adapter persists them. The JSON-file and SQL adapters store both. Cookies and client scan windows live in the server process and reset on restart; a pull with a cookie this process did not issue, such as one served earlier by another server, gets every record.
- Several servers can share a PostgreSQL or MySQL database; see [SQL limitations](sql.md#sql-limitations). `server.subscribe` sees only commits made through its own server.
- Pokes come from the `TandemServer` instance that committed the write, or from storage `subscribe` notifications. Writes made by other processes or directly to the database do not poke clients unless storage reports them. Event streams connected to another process miss those pokes and rely on the client's fallback pull. A storage notification pokes every connected client. The server ignores notifications that arrive while it commits its own write, so an external write reported in that window pokes no one; clients see it on their next pull.
- The server has no built-in identity or read permission system. Named mutations support `authorize` hooks, but raw operations bypass them. Authenticate and authorize `push`, `pull`, and `connect` in your transport, including the event stream route. Close all affected connections when access ends, so revoked clients stop receiving pokes. See [Permissions](permissions.md).
