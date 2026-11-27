# Phase 5: Remote sync engine

## Problem

After [Phase 4](04-phase-4-stateless-backend.md), the backend runs in serverless functions, and they cannot hold a client's event stream past one request. So nothing pokes a client when another client's write commits, and other users' changes arrive only on the fallback pull, up to 60 seconds later. For a collaborative app, that is not live sync.

## Change

Run `TandemSyncEngine` in a long-lived process, one per scope: a Durable Object, a Rivet actor, or a small Node service. The backend calls the [Phase 3](03-phase-3-split.md) interface over HTTP. The engine needs no database, so it can live anywhere the backend can reach.

```services [A commit from a function pokes a client of a remote engine (proposed)]
service Client "Client"
service Fn "TandemBackend (function)"
service Engine "TandemSyncEngine (object per scope)"
  state windows = none

start "A client pulls through a function, then another client's push pokes it"
  > The function calls the engine over HTTP after each pull and commit.

step "Client connects to the engine and pulls through the backend"
  Client -> Engine: connect (WebSocket or SSE, signed client token)
  Client -> Fn: pull()
  Fn -> Engine: setWindow(client, window, view, seq 1)
  Engine.windows = client: tasks where project = A

step "Another client's push commits task 7 in project A"
  Fn -> Engine: commit([{ key: task 7, before, after }], pusher)
  Engine -> Client: poke
  Client -> Fn: pull()
```

## Ordering between backend and engine

In one process, calls arrive in order. Over HTTP they do not, so the engine handles three cases:

| Case | Handling |
| --- | --- |
| An older pull's `setWindow` arrives after a newer one | The client sends a sequence number with each pull; the backend passes it on; the engine drops anything older than the newest it has |
| A commit lands between a pull's read and its `setWindow` | The engine keeps writes from the last few seconds. On `setWindow`, it checks them against the new window and pokes if any match |
| The backend crashes after committing, before `engine.commit` | Nobody is poked; the client's 60-second fallback pull repairs it |

## Auth

The backend calls the engine with a shared secret. A client connects with a short-lived token the backend signs with Web Crypto during pull, naming the client ID and scope, so the engine needs no call back to the backend.

```ts [Wiring (proposed)]
// Backend, in a function
const backend = new TandemBackend({
	schema, relations, storage, mutators,
	engine: remoteTandemSyncEngine({ url: `${SYNC_URL}/scopes/${scope}`, secret }),
})

// Engine host, one Durable Object per scope
export class TandemEngine extends createTandemSyncEngineObject({ relations, secret }) {}
```

## Phase goals

1. **Live updates on serverless.** An app whose backend runs on Vercel with Postgres sees other clients' commits within one poke and pull, not the 60-second fallback.
2. **No missed pokes from reordering.** Delayed or reordered `setWindow` and `commit` calls never leave a client unpoked when its results changed, except after a lost `commit`, which the fallback pull repairs.
3. **Verification.** An end-to-end test runs the backend and engine as separate servers. `dst/` treats backend-to-engine calls as network messages that can be delayed, reordered, or dropped, and checks that every client reading a written collection was poked, unless a dropped `commit` caused the miss and the fallback pull repaired it within its interval.
