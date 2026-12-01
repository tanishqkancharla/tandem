# Phase 3: Split backend and sync engine ✅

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
+   B -->|setWindow, commit collections| E[TandemSyncEngine: windows, connections, pokes]
+   C -->|connect| E
+   E -->|poke| C
    %% ref node:S [[packages/server/src/TandemServer.ts#TandemServer]]
```

## The interface

The backend tells the engine two things: the window of each client's pull, and the collections each commit wrote. The engine needs no storage, schema, or database connection, which is what lets [Phase 5](05-phase-5-remote-engine.md) put it in another process. The engine pokes as today: a client whose window reads a collection the commit wrote, and the pusher, so it pulls its acknowledgement.

Collection names are all that rule reads. What the engine should receive per write, such as record keys or values, is an [open question](06-deferred.md#what-commits-tell-the-engine) to revisit; collections cover every phase through [Phase 5](05-phase-5-remote-engine.md).

```ts [Backend, engine, and bundle (proposed)]
interface TandemSyncEngineApi {
	/** After each pull: the window the client now reads. */
	setWindow(clientId: ClientId, window: ScanWindow): Promise<void>
	/** After each commit: the collections it wrote, and the client that pushed it or undefined for a server-side commit. */
	commit(collections: CollectionName[], pusher: ClientId | undefined): Promise<void>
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

`pusher` is required so every call site decides: a push passes its client, and a rejected push passes `[]` with it so the pusher still pulls its acknowledgement; server code, such as `server.mutate` or an `afterCommit` hook, passes `undefined`.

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

## Result

Committed locally in `bf26ef5` (the core rename) and `d00fae3` (the split), not pushed. `TandemServer` is now a bundle of a `TandemBackend` and a `TandemSyncEngine`, and apps that construct it keep working.

| Check | Before (`9f52c57`) | After (`d00fae3`) |
| --- | --- | --- |
| DST, 100 seeds, 5 clients, 20% faults, 3% crashes | 92 ok, 8 ordinary-checkpoint mismatches | Same; the whole report, including every coverage counter, is byte-identical |
| 300 streamed chunks, viewer pulls taking 15 ms | 300 pokes, 100 pulls, 100 text updates, empty SSE frames | 300 pokes, 101 pulls, 101 text updates, empty SSE frames |
| Engine tests with no storage | n/a | 7 tests drive `connect`, `setWindow`, `commit`, and `invalidateAll` directly |
| Backend drops removals when it reports a commit | n/a | Fails the offset-window test |
| Push whose second mutation does not decode | n/a | 400, and the first mutation is not applied |

Pull counts differ by one because of timing. All suites pass: core 173, server 114 (MySQL and Postgres included), sync 11, DST 144, and the Cloudflare, agent-chat, and todo browser tests. A review subagent found no P0s; its P1s (lost server-level poke tests, unchecked `scanWindow` entries in `handleTandemRequest`, and undocumented `onDisconnect` wiring) are fixed in `d00fae3`.

Differences from the plan:

- An earlier draft of this page had `commit` take records with keys and before-and-after values. A `before` value would cost a read per write, which Phase 2 removed, and nothing reads keys or values yet, so it takes collection names; the right per-write shape is an [open question](06-deferred.md#what-commits-tell-the-engine).
- The engine has a third call, `invalidateAll()`, for storage notifications, which say only that something changed.
- `pull` takes no `context`: nothing would read it yet.
- `TandemSyncEngine` takes `onDisconnect`, which `TandemServer` wires to `backend.forget(clientId)`, so the backend's per-client diffs still last only as long as the client's connections.
- DST runs the bundle, not a separately gated engine. In-process engine calls cannot fail or reorder, so gating them would test faults that cannot happen; [Phase 5](05-phase-5-remote-engine.md) makes them network calls.
- Storage adapters keep their `TandemServer*` names.
- `@tanishqkancharla/tandem-server` re-exports both packages, so its imports and `/sql` entry are unchanged.

## What changed in each API

Each stack follows one call an app makes on `TandemServer`, before the split (`-`) and after (`+`). Rows marked with a space did not change.

```callstack [server.push(args, options)]
-response = TandemServer.push(args, options) [[9f52c57:packages/server/src/TandemServer.ts#L450-L460]]
+response = TandemServer.push(args, options) [[d00fae3:packages/server/src/TandemServer.ts#L89-L92]]
+└── TandemBackend.push(args, options) [[d00fae3:packages/backend/src/TandemBackend.ts#L442-L452]]
     └── run queue: applyPush(clientId, mutations) [[d00fae3:packages/backend/src/TandemBackend.ts#L550]]
         ├── for each mutation: run mutator or ops, stage the ack
         └── commitTransaction(tx, { push, clientId }) [[d00fae3:packages/backend/src/TandemBackend.ts#L816-L849]]
             ├── storage.commit(writes)
-            ├── changes = { collections, pusher: clientId }
-            └── emitPokes(changes) [[9f52c57:packages/server/src/TandemServer.ts#L868-L880]] # loops syncClients in this class
+            ├── collections = distinct collections of every set and remove
+            └── await engine.commit(collections, clientId) [[d00fae3:packages/sync/src/TandemSyncEngine.ts#L106-L122]]
+                └── poke pusher, readers of a written collection, clients with no window
```

```callstack [server.pull(args)]
-response = TandemServer.pull(args) [[9f52c57:packages/server/src/TandemServer.ts#L462-L469]]
+response = TandemServer.pull(args) [[d00fae3:packages/server/src/TandemServer.ts#L94]]
+└── TandemBackend.pull(args) [[d00fae3:packages/backend/src/TandemBackend.ts#L454-L461]]
     └── run queue: readPull(args) [[d00fae3:packages/backend/src/TandemBackend.ts#L758-L814]]
         ├── lastMutationId = read tandem_clients
         ├── records = executeScanWindowAsync(window)
         ├── patch = diff records against the cookie's view
-        ├── dependencies = scanWindowDependencies(window), only if connected [[9f52c57:packages/server/src/TandemServer.ts#L805]]
-        ├── syncClients[clientId] = { view, cookie, dependencies } [[9f52c57:packages/server/src/TandemServer.ts#L824-L826]]
+        ├── views[clientId] = { cookie, records } [[d00fae3:packages/backend/src/TandemBackend.ts#L802]]
+        ├── await engine.setWindow(clientId, window) [[d00fae3:packages/backend/src/TandemBackend.ts#L803-L807]]
+        │   └── keep dependencies only if the client is connected [[d00fae3:packages/sync/src/TandemSyncEngine.ts#L88-L99]]
         └── return { cookie, patch, lastMutationId }
```

```callstack [server.commit(tx) and server.mutate.name(args)]
-TandemServer.commit(tx) / runNamedMutator(name, args) [[9f52c57:packages/server/src/TandemServer.ts#L370-L433]]
+TandemServer.commit(tx) / mutate.name(args) [[d00fae3:packages/server/src/TandemServer.ts#L55-L65]]
+└── TandemBackend.commit(tx) / runNamedMutator(name, args) [[d00fae3:packages/backend/src/TandemBackend.ts#L368-L432]]
     └── run queue: commitTransaction(tx, { commit })
         ├── storage.commit(writes)
-        └── emitPokes({ collections, pusher: undefined })
+        └── await engine.commit(collections, undefined) # server code has no pusher
```

```callstack [server.connect and the event stream]
-response = createTandemEventStreamResponse({ remote: server, clientId }) [[9f52c57:packages/server/src/TandemEventStream.ts#L31-L108]]
-├── disconnect = await remote.connect({ clientId, poke }) # could fail: 503
-│   └── syncClients[clientId].pokes.add(poke) [[9f52c57:packages/server/src/TandemServer.ts#L436-L448]]
-└── on close: await disconnect() → delete syncClients[clientId] if last
+response = createTandemEventStreamResponse({ engine: server.engine, clientId }) [[d00fae3:packages/sync/src/TandemEventStream.ts#L26-L89]]
+├── disconnect = engine.connect({ clientId, poke }) [[d00fae3:packages/sync/src/TandemSyncEngine.ts#L71-L86]] # synchronous
+│   └── clients[clientId].pokes.add(poke)
+└── on close: disconnect()
+    └── if last: delete clients[clientId], onDisconnect(clientId)
+        └── backend.forget(clientId) [[d00fae3:packages/server/src/TandemServer.ts#L49]] # drops the cookie and view
```

```callstack [Storage notification]
 storage.subscribe(onChange) [[d00fae3:packages/backend/src/TandemBackend.ts#L346-L350]]
 ├── if this instance is committing or closed: ignore
-└── pokeClient(every syncClient)
+└── engine.invalidateAll() [[d00fae3:packages/sync/src/TandemSyncEngine.ts#L124-L127]] # pokes every connection
```

```callstack [POST /api/tandem in the examples]
-app.post("/api/tandem") [[9f52c57:examples/todo/apps/server/src/app.ts#L147-L178]]
-├── request = validateRequest(json) [[9f52c57:examples/todo/apps/server/src/app.ts#L39-L55]] # each example wrote its own
-└── result = executeRequest(server, request) → server.push / server.pull
+app.post("/api/tandem") → handleTandemRequest(server.backend, request) [[d00fae3:packages/backend/src/handleTandemRequest.ts#L85-L112]]
+├── sync = readSyncRequest(body, schema) [[d00fae3:packages/backend/src/handleTandemRequest.ts#L30-L78]]
+│   ├── check envelope, clientId, and each scanWindow collection
+│   └── decode every mutation before applying any; otherwise 400
+└── return Response.json(backend.push(args, options) or backend.pull(args))
```

## Commit summary

`bf26ef5` Rename the client's SyncEngine to TandemClientSync

1. **Rename.** The class and its file become `TandemClientSync` ([[bf26ef5:packages/core/src/sync/TandemClientSync.ts]]), so "sync engine" means only the server piece.

`d00fae3` Split TandemServer into a backend and a sync engine

1. **Engine.** [[d00fae3:packages/sync/src/TandemSyncEngine.ts#L14-L27]] defines `TandemSyncEngineApi`. `TandemSyncEngine` keeps connections and each client's window dependencies, and pokes the pusher, clients whose window reads a written collection, and clients with no window yet ([[d00fae3:packages/sync/src/TandemSyncEngine.ts#L106-L122]]).
2. **Backend.** `TandemBackend` is the old server without connections. It calls `setWindow` inside its run queue after each pull ([[d00fae3:packages/backend/src/TandemBackend.ts#L803-L807]]) and `commit` after each commit ([[d00fae3:packages/backend/src/TandemBackend.ts#L833-L848]]).
3. **Bundle.** [[d00fae3:packages/server/src/TandemServer.ts]] builds both, wires `onDisconnect` to `backend.forget`, and delegates its methods.
4. **HTTP.** `handleTandemRequest(backend, request, options)` ([[d00fae3:packages/backend/src/handleTandemRequest.ts]]) checks the envelope, decodes every mutation before applying any, and returns a `Response`. `createTandemEventStreamResponse` takes `engine`. The todo and Cloudflare examples use both.
5. **Renames.** `TandemBackendTransaction`, `TandemBackendStorageApi`, and `TandemBackendError` replace their `TandemServer*` names.
6. **Tests.** Engine and event stream tests move to `packages/sync` and drive the engine alone. Server tests run against the bundle, with new tests for the backend-to-engine wiring and `handleTandemRequest`.
7. **Docs.** `docs/server.md` explains the two pieces and how to wire them yourself; the event stream examples pass `engine: server.engine`.

```changes
d00fae3
packages/sync/src/TandemSyncEngine.ts
packages/sync/src/TandemEventStream.ts
packages/backend/src/TandemBackend.ts
packages/backend/src/handleTandemRequest.ts
packages/server/src/TandemServer.ts
packages/server/src/index.ts
packages/sync/test/TandemSyncEngine.spec.ts
packages/sync/test/TandemEventStream.spec.ts
packages/server/test/LivePokes.spec.ts
packages/server/test/handleTandemRequest.spec.ts
examples/todo/apps/server/src/app.ts
examples/cloudflare/apps/server/src/index.ts
docs/server.md
```
