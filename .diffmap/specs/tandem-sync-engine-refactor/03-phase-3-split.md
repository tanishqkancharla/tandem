# Phase 3: Split backend and sync engine

## Problem

[[packages/server/src/TandemServer.ts#TandemServer]] does two jobs in one class: it runs mutators and pulls against storage, and it holds open connections and decides whom to poke. Both jobs share `syncClients` and the run queue. A serverless function can do the first job but not the second, because it cannot hold a connection past its request. Before the two jobs can run in different processes ([Phases 4](04-phase-4-stateless-backend.md) and [5](05-phase-5-remote-engine.md)), they need to stop sharing memory and talk through an interface small enough to send over HTTP.

The split changes no behavior, so it is safe to land alone. On its own it buys nothing for users; land it right before [Phase 4](04-phase-4-stateless-backend.md).

## Change

Split the class into `TandemBackend` and `TandemSyncEngine`, and keep `TandemServer` as the bundle of both in one process.

```mermaid diff [One class becomes two pieces and a bundle]
flowchart LR
-   C[Client] -->|push, pull, connect| S[TandemServer: mutators, views, connections, pokes]
-   S --> DB[(Storage)]
+   C[Client] -->|push, pull| B[TandemBackend: mutators, reads, diffs]
+   B --> DB[(Storage)]
+   B -->|setWindow, commit writes| E[TandemSyncEngine: windows, connections, pokes]
+   C -->|connect| E
+   E -->|poke| C
    %% ref node:S [[packages/server/src/TandemServer.ts#TandemServer]]
```

## The interface

The backend tells the engine two things: the window of each client's pull, and what each commit wrote. The engine needs no storage, schema, or database connection, which is what lets [Phase 5](05-phase-5-remote-engine.md) put it in another process. In this phase the engine pokes as today: a client whose window reads a collection the commit wrote, and the pusher, so it pulls its acknowledgement. Sending whole windows and writes, with values before and after, rather than collection names, costs nothing now and lets [exact pokes](06-deferred.md#exact-pokes) change mostly the engine later.

```ts [Backend, engine, and bundle (proposed)]
type TandemWrite = { collection: string; key: string; before?: Rec; after?: Rec }

interface TandemSyncEngineApi {
	/** After each pull: the window the client now reads. */
	setWindow(clientId: ClientId, window: ScanWindow): Promise<void>
	/** After each commit: the written records, and the client that pushed them or undefined for a server-side commit. */
	commit(writes: TandemWrite[], pusher: ClientId | undefined): Promise<void>
}

class TandemSyncEngine implements TandemSyncEngineApi {
	constructor(args: { relations: AnyRelations; pokeInterval?: number | TimerApi })
	connect(args: { clientId: ClientId; poke: () => void }): () => void
}

class TandemBackend {
	constructor(args: TandemBackendArgs & { engine?: TandemSyncEngineApi })
	push(args, options?: { context?: Context }): Promise<PushResponse>
	pull(args, options?: { context?: Context }): Promise<PullResponse>
}

class TandemServer {
	readonly engine: TandemSyncEngine
	readonly backend: TandemBackend // constructed with engine: this.engine
}
// [!note L12] SSE streams, Durable Object sockets, and Rivet connections register here.
// [!note L16] Without an engine, clients sync by their own pushes and fallback pulls.
// [!note L18] pull gains a context so apps can authorize reads, as push already can.
```

`pusher` is required so every call site decides: a push passes its client, and a rejected push passes `[]` with it so the pusher still pulls its acknowledgement; server code, such as `server.mutate` or an `afterCommit` hook, passes `undefined`. The engine does not get the record keys a pull returned, because poking by collection does not use them; [exact pokes](06-deferred.md#exact-pokes) add them when built.

`subscribe` and `query` stay on the backend and see only commits made through it. `TandemServerTransaction` and `TandemServerStorageApi` become `TandemBackendTransaction` and `TandemBackendStorageApi`.

## Packages and names

| Package | Contents |
| --- | --- |
| `@tanishqkancharla/tandem-backend` | `TandemBackend`, transactions, storage APIs, `/sql` adapters |
| `@tanishqkancharla/tandem-sync` | `TandemSyncEngine`, `createTandemEventStreamResponse` |
| `@tanishqkancharla/tandem-server` | `TandemServer`, the bundle; later the Durable Object and Rivet adapters |

Core's client loop, [[packages/core/src/sync/SyncEngine.ts#SyncEngine]], becomes `TandemClientSync`, so "sync engine" means only the server piece.

## Phase goals

1. **Same behavior, smaller pieces.** Apps that write `new TandemServer(...)` keep working, with the event stream route taking `server.engine`:

```ts [Routes after the split (proposed)]
const server = new TandemServer({ schema, relations, storage, mutators })
app.post("/api/tandem", (c) => handleTandemRequest(server.backend, c.req.raw))
app.get("/api/tandem/events", (c) =>
	createTandemEventStreamResponse({
		engine: server.engine,
		clientId,
		signal: c.req.raw.signal,
	}),
)
```

2. **One request handler.** `handleTandemRequest(backend, request, { context })` decodes push and pull with `MutationApi.codec`, passes `context` to both, and returns a `Response`. The todo and Cloudflare examples use it instead of their own decoding.
3. **Engine tested alone.** The engine's tests drive `setWindow`, `commit`, and `connect` directly, with no storage.
4. **Verification.** Existing server tests pass against `TandemServer` unchanged in behavior; live poke and event stream tests move to `packages/sync`; `dst/` models the engine as its own actor so [Phase 5](05-phase-5-remote-engine.md) can separate it.
