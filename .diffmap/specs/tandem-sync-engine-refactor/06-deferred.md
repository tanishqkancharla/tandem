# Deferred work

These changes help in some cases but are not needed to run Tandem on serverless hosts. Each waits for its trigger: an observed problem that makes it worth building.

| Work | Problem it solves | Trigger |
| --- | --- | --- |
| [What commits tell the engine](#what-commits-tell-the-engine) | Clients pull for writes that cannot change their results | Open; revisit before Phase 5, with empty pulls measured |
| [Persist views](#persist-views) | Pulls after a restart, or on a stateless backend, resend every record | Full-snapshot pulls measured as too large |
| [Pull after push](#pull-after-push) | A pusher depends on a poke to clear its pending mutation | A custom remote or engine that cannot poke the pusher |
| [Durable Object adapter](#durable-object-adapter) | SSE keeps objects awake and billed; apps copy request decoding | An app needs hibernation, or asks for the adapter |
| [Rivet adapter](#rivet-adapter) | No Rivet guide | An app asks |

## What commits tell the engine

**Open question.** After [Phase 3](03-phase-3-split.md), `engine.commit` receives only the collections a commit wrote, so the engine pokes every client whose window reads one of them. In a scope where clients watch different projects, a write to project A makes clients watching project B pull, and their pulls return nothing. Each wasted pull scans every row of each collection the window reads ([[packages/backend/src/storage/TandemServerSqlStorage.ts#TandemServerSqlStorage.scan]]).

Narrowing pokes needs more per write than a collection name, but the model is not settled. Matching each write's record key and before-and-after values against each client's queries ("exact pokes") is one candidate, and not the planned one: `before` costs a storage read per written record, and it puts record values in the engine. Revisit this before [Phase 5](05-phase-5-remote-engine.md) sends commits over the network.

**Measure first.** Add a counter of pulls that return an empty patch after a poke to `dst/` and the todo example.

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
