# Deferred work

These changes help in some cases but are not needed to run Tandem on serverless hosts. Each waits for its trigger: an observed problem that makes it worth building.

| Work | Problem it solves | Trigger |
| --- | --- | --- |
| [Exact pokes](#exact-pokes) | Clients pull for writes that cannot change their results | Empty pulls measured high in a real or example app |
| [Persist views](#persist-views) | Pulls after a restart, or on a stateless backend, resend every record | Full-snapshot pulls measured as too large |
| [Pull after push](#pull-after-push) | A pusher depends on a poke to clear its pending mutation | A custom remote or engine that cannot poke the pusher |
| [Durable Object adapter](#durable-object-adapter) | SSE keeps objects awake and billed; apps copy request decoding | An app needs hibernation, or asks for the adapter |
| [Rivet adapter](#rivet-adapter) | No Rivet guide | An app asks |

## Exact pokes

**Problem.** The engine pokes every client whose window reads a collection the commit wrote ([[packages/server/src/TandemServer.ts#TandemServer.emitPokes]]). In a scope where clients watch different projects, a write to project A makes clients watching project B pull, and their pulls return nothing. Each wasted pull scans every row of each collection the window reads ([[packages/server/src/storage/TandemServerSqlStorage.ts#TandemServerSqlStorage.scan]]).

**Change.** Poke a client only when it has a written record, or when the record's old or new value matches one of its query nodes. The engine indexes clients by record key and by collection, so a write checks only clients that could match. [Phase 3](03-phase-3-split.md) already sends windows and before-and-after values. This adds the record keys each pull returned as a `view` argument to `setWindow`; the rest changes only in the engine.

```ts [The rule (proposed)]
function mayChange(client: SyncClient, write: TandemWrite): boolean {
	if (client.view.has(write.key)) return true
	const values = [write.before, write.after].filter((v) => v !== undefined)
	return values.some((value) =>
		client.nodes.some((node) => matches(node, write.collection, value)),
	)
}
```

**Measure first.** Add a counter of pulls that return an empty patch after a poke to `dst/` and the todo example. Build this when that share is high in a realistic workload.

## Persist views

**Problem.** A pull returns only records that changed since the client's last pull, using a view the server keeps per client in memory. After a restart, and on every pull to a stateless backend ([Phase 4](04-phase-4-stateless-backend.md)), there is no view, so the pull returns every record in the window. For small windows that costs little.

**Change.** Store each client's cookie and view in a `tandem_client_views` table, written by a pull that changes it.

## Pull after push

**Problem.** Only a pull clears acknowledged mutations from the client's outbox, so the engine pokes the pusher after its commit, and both example remotes also poke themselves ([[examples/todo/apps/web/src/TodoHttpRemote.ts#TodoHttpRemote]]). [Phase 3](03-phase-3-split.md) passes the pusher to `engine.commit`, which covers it.

**Change.** [[packages/core/src/sync/SyncEngine.ts#SyncEngine]] queues a pull after each successful push, without awaiting it, so the client does not depend on a poke.

## Durable Object adapter

**Problem.** The Cloudflare example holds SSE streams, which keep its object awake, and decodes requests by hand ([[examples/cloudflare/apps/server/src/index.ts]]).

**Change.** An adapter running `TandemServer` per object over object SQLite, with hibernatable WebSockets. Hibernation drops the engine's memory, so it also needs windows stored with views.

## Rivet adapter

**Problem.** No guide or helper for running Tandem in a Rivet actor.

**Change.** A `tandemActor` with push and pull actions, and pokes sent to the chosen connections as actor events.
