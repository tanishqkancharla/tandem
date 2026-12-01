# Quickstart

This guide builds a todo app where a React client syncs through a `TandemServer`. The complete version is in [`examples/todo`](https://github.com/tanishqkancharla/tandem/tree/main/examples/todo).

## Install

```sh
pnpm add @tanishqkancharla/tandem-core @tanishqkancharla/tandem-react
pnpm add @tanishqkancharla/tandem-server # server only
```

## 1. Define a schema

Share the schema between client and server.

```ts
// shared/schema.ts
import { collection, defineSchema, t } from "@tanishqkancharla/tandem-core"

export const schema = defineSchema({
	todos: collection({
		id: t.id(),
		text: t.string(),
		complete: t.boolean(),
		createdAt: t.number(),
	}),
})

export type Todo = {
	id: string
	text: string
	complete: boolean
	createdAt: number
}

export type TodoSchema = { todos: Todo }
```

Field builders are `t.id()`, `t.string()`, `t.number()`, and `t.boolean()`. To use compound IDs or custom storage encodings, see [Server](server.md#compound-ids).

## 2. Create a client

```ts
// client/db.ts
import { TandemClient } from "@tanishqkancharla/tandem-core"
import { TandemClientIndexedDbStorage } from "@tanishqkancharla/tandem-core/indexeddb"
import { schema, type TodoSchema } from "../shared/schema"
import { todoRemote } from "./remote"

export const db = new TandemClient({
	schema,
	// Optional. Persists the local database across reloads.
	clientStorage: new TandemClientIndexedDbStorage<TodoSchema>({
		dbName: "todos",
		schema,
	}),
	// Optional. Without it, the client is a local-only database.
	remote: todoRemote,
	// Let the React provider manage the connection.
	autoConnect: false,
})
```

`db.ready` resolves once the client has loaded from `clientStorage`.

## 3. Read and write

Queries are plain objects. See [Queries](queries.md) for every option.

```ts
const open = db.query({
	collection: "todos",
	where: { complete: false },
	orderBy: { createdAt: "desc" },
})

const { result, destroy } = db.subscribe({ collection: "todos" }, (todos) => {
	console.log(todos)
})
destroy()
```

Writes go through transactions. `commit` applies the changes locally right away, and its promise resolves once the remote accepts the push. If the push fails in transit, the promise rejects and the write stays pending for the next push. If the server refuses the write, the promise rejects with `MutationRejectedError` and the next pull rolls the write back. While the client is disconnected, `commit` resolves without pushing. See [Completion and failures](mutations.md#completion-and-failures).

```ts
const tx = db.transact()
tx.set("todos", {
	id: crypto.randomUUID(),
	text: "Learn Tandem",
	complete: false,
	createdAt: Date.now(),
})
tx.update("todos", "todo-1", { complete: true })
tx.remove("todos", "todo-2")
await db.commit(tx)
```

A transaction also exposes `get`, `list`, and `scan` for reads that should see its own uncommitted writes.

`update` assigns only supplied top-level fields on an existing record. Omitted fields stay unchanged; supplied objects and arrays replace that entire field. Identity cannot change, missing records and empty payloads are no-ops, and field deletion is not supported. Use `set` for a complete replacement.

## 4. Use it in React

`TandemClientProvider` renders `fallback` (default `null`) until `db.ready` resolves, or until a `ready` promise you pass instead. With `connect`, it connects on mount and disconnects on unmount.

```tsx
// client/main.tsx
import { TandemClientProvider } from "@tanishqkancharla/tandem-react"
import { createRoot } from "react-dom/client"
import { App } from "./App"
import { db } from "./db"

createRoot(document.getElementById("root")!).render(
	<TandemClientProvider client={db} connect>
		<App />
	</TandemClientProvider>,
)
```

Bind the hooks to your schema once, then use them in components.

```tsx
// client/App.tsx
import {
	useTandemQuery,
	useTandemTransaction,
	type UseTandemQuery,
	type UseTandemTransaction,
} from "@tanishqkancharla/tandem-react"
import type { TodoSchema } from "../shared/schema"

const useQuery: UseTandemQuery<TodoSchema> = useTandemQuery
const useTransaction: UseTandemTransaction<TodoSchema> = useTandemTransaction

export function App() {
	const todos =
		useQuery({ collection: "todos", orderBy: { createdAt: "desc" } }) ?? []

	const addTodo = useTransaction((tx, text: string) => {
		tx.set("todos", {
			id: crypto.randomUUID(),
			text,
			complete: false,
			createdAt: Date.now(),
		})
	})

	const toggleTodo = useTransaction((tx, id: string) => {
		const todo = tx.get("todos", id)
		if (todo) tx.update("todos", id, { complete: !todo.complete })
	})

	return (
		<div>
			{todos.map((todo) => (
				<label key={todo.id}>
					<input
						type="checkbox"
						checked={todo.complete}
						onChange={() => toggleTodo(todo.id)}
					/>
					{todo.text}
				</label>
			))}
			<button onClick={() => addTodo("New todo")}>Add</button>
		</div>
	)
}
```

The package also exports `useTandemClient` for direct client access and `useEntity(collection, id)` for reading a single record.

## 5. Add a server

Run a `TandemServer` and expose its backend and sync engine over HTTP.

This example omits authentication and access checks. Before exposing it to users, follow [Permissions](permissions.md) for pushes, pulls, and the event route. The [schema compatibility guide](migrations.md) covers changes to persisted data and older clients.

```ts
// server/index.ts
import {
	TandemServer,
	TandemServerJsonFileStorage,
} from "@tanishqkancharla/tandem-server"
import { schema, type TodoSchema } from "../shared/schema"

const server = new TandemServer({
	schema,
	relations: {},
	storage: new TandemServerJsonFileStorage<TodoSchema>({
		filePath: "./data/tandem.json",
	}),
})

// In your HTTP framework:
// POST /api/tandem { action: "push" | "pull", args } -> the response below
// GET /api/tandem/events?clientId=... -> the event stream below
```

`handleTandemRequest` reads the `{ action, args }` body, decodes push mutations with the schema's [collection codecs](server.md#collection-codecs), and returns a `Response`:

```ts
import { handleTandemRequest } from "@tanishqkancharla/tandem-server"

const sync = (request: Request) => handleTandemRequest(server.backend, request)
```

The events route streams pull hints to the browser as server-sent events. It returns a standard `Response`, so fetch-style frameworks such as Hono can return it directly:

```ts
import { tag, type ClientId } from "@tanishqkancharla/tandem-core"
import { createTandemEventStreamResponse } from "@tanishqkancharla/tandem-server"

function events(request: Request) {
	const clientId = new URL(request.url).searchParams.get("clientId")
	if (!clientId) return new Response("Missing clientId", { status: 400 })
	return createTandemEventStreamResponse({
		engine: server.engine,
		clientId: tag<ClientId>(clientId),
		signal: request.signal,
	})
}
```

On the client, implement `RemoteApi` by forwarding each call to that endpoint.

```ts
// client/remote.ts
import {
	connectTandemEventSource,
	type RemoteApi,
} from "@tanishqkancharla/tandem-core"
import type { TodoSchema } from "../shared/schema"

async function call(action: "push" | "pull", args: unknown) {
	const response = await fetch("/api/tandem", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ action, args }),
	})
	if (!response.ok) throw new Error(`Tandem ${action} failed`)
	return response.json()
}

export const todoRemote: RemoteApi<TodoSchema> = {
	async connect({ clientId, poke }) {
		return connectTandemEventSource({
			url: `/api/tandem/events?clientId=${encodeURIComponent(clientId)}`,
			poke,
		})
	},
	push: (args) => call("push", args),
	pull: (args) => call("pull", args),
}
```

`connectTandemEventSource` pulls when the stream opens or reconnects, on every server poke, and every 60 seconds as a fallback (`pullInterval`; `null` turns it off). The browser's `EventSource` reconnects dropped streams on its own. When it gives up, such as after an error response, the helper reopens the stream after `reconnectDelay` (5 s by default). Pass `eventSourceInit` for `EventSource` options such as `withCredentials`.

Outside a browser, such as in Node, Cloudflare Workers, or React Native, the runtime may have no global `EventSource`. Pass one with the `EventSource` option, such as the one from the [`eventsource`](https://www.npmjs.com/package/eventsource) package. `eventSourceInit` then takes that constructor's options:

```ts
import { EventSource } from "eventsource"

connectTandemEventSource({ url, poke, EventSource })
```

The client only pulls data for queries it subscribes to, so another client's writes appear once a matching `subscribe` or `useTandemQuery` is active.

## Next steps

- [Client](client.md) and [Queries](queries.md): client configuration and reads
- [Mutations](mutations.md) and [Server](server.md): writes and server APIs
- [Choosing storage](sql.md): PostgreSQL, MySQL, D1, and JSON file adapters
- [Add Tandem to an existing API server](existing-api-server.md): reuse your backend and application routes
- [How sync works](sync.md): what push, pull, and rebase do
