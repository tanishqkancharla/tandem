# Phase 8: Hosted sync engine

## Problem

After [Phase 4](04-phase-4-stateless-backend.md), the backend runs in serverless functions, but those functions cannot hold a client's event stream past one request. So nothing pokes a client when another client's write commits, and other users' changes arrive only on the fallback pull, up to 60 seconds later. For a collaborative app, that is not live sync.

## Change

`TandemSyncEngine` runs as its own long-lived service. The backend calls the [Phase 3](03-phase-3-split.md) interface over HTTP through `remoteTandemSyncEngine`, and clients connect to the engine directly for events. One engine serves the whole deployment; routing clients to several engines by scope is [deferred](09-deferred.md#scopes-and-engine-routing).

```services [A commit in one function pokes a client of the hosted engine (proposed)]
service Client "Client"
service Fn "TandemBackend (function)"
service Engine "TandemSyncEngine (hosted)"
  state windows = none

start "A client pulls through a function, then another client's push pokes it"
  > The function calls the engine over HTTP after each pull and commit.

step "Client connects to the engine and pulls through the backend"
  Client -> Engine: connect (event stream, credential from Phase 6)
  Client -> Fn: pull()
  Fn -> Engine: setWindow(client, window, seq 1)
  Engine.windows = client: tasks where project = A

step "Another client's push commits task 7 in project A"
  Fn -> Engine: commit(["tasks"], pusher)
  Engine -> Client: poke
  Client -> Fn: pull()
```

## Engine state

Connections live in memory, because only the process holding a stream can write to it. Everything else the engine remembers goes through the storage interface from [Phase 5](05-phase-5-backend-cleanup.md), so a host can later put it in the app's database or Durable Object storage. This phase ships only memory.

```ts [Engine state as tuples (proposed)]
type TandemSyncEngineTuple =
	| { key: ["window", ClientId]; value: { window: ScanWindow; seq: number } }
	| { key: ["commit", at: number, id: string]; value: { collections: CollectionName[] } } // the last few seconds

new TandemSyncEngine({
	relations,
	storage: new TandemMemoryStorage<TandemSyncEngineTuple>(), // the default
})
```

The engine stores each window, not just the collections it reads, so storage stays plain JSON. It derives the collections again after loading a window.

## Ordering between backend and engine

In one process, calls arrive in order. Over HTTP they do not, so the engine handles three cases:

| Case | Handling |
| --- | --- |
| An older pull's `setWindow` arrives after a newer one | The client sends a sequence number with each pull, the backend passes it on, and the engine drops anything older than the newest it has |
| A commit lands between a pull's read and its `setWindow` | The engine keeps the collections that commits wrote in the last few seconds. On `setWindow`, it checks them against the new window and pokes if any match |
| The backend crashes after committing, before `engine.commit` | Nobody is poked; the client's 60-second fallback pull repairs it |

## Hosting

The engine is a fetch handler too, so it runs anywhere [Phase 7](07-phase-7-backend-handlers.md)'s backend handler runs, as long as the process is long-lived. Backend calls carry the shared secret, and client connects carry the credential chosen in [Phase 6](06-phase-6-auth.md).

```ts [Wiring (proposed)]
// The engine service, for example a small Node server on Fly or Railway
serve(toNodeHandler(createTandemSyncEngineHandler({ relations, secret })))

// The backend, in a function
const backend = new TandemBackend({
	schema, relations, storage, mutators,
	engine: remoteTandemSyncEngine({ url: SYNC_ENGINE_URL, secret }),
})
```

## Phase goals

1. **Live updates on serverless.** An app whose backend runs on Vercel with Postgres sees other clients' commits within one poke and pull, not the 60-second fallback.
2. **No missed pokes from reordering.** Delayed or reordered `setWindow` and `commit` calls never leave a client unpoked when its results changed, except after a lost `commit`, which the fallback pull repairs.
3. **Engine restarts heal.** After the engine restarts, clients reconnect, the stream's `ready` event starts a pull, and the pull sets each window again.
4. **Verification.** An end-to-end test runs the backend and engine as separate servers on different origins. `dst/` treats backend-to-engine calls as network messages that can be delayed, reordered, or dropped, and checks that every client reading a written collection was poked, unless a dropped `commit` caused the miss and the fallback pull repaired it within its interval.
