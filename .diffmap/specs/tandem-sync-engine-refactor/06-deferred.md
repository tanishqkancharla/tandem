# Deferred work

These changes help in some cases but are not needed to run Tandem on serverless hosts. Each waits for its trigger: an observed problem that makes it worth building.

| Work | Problem it solves | Trigger |
| --- | --- | --- |
| [What commits tell the engine](#what-commits-tell-the-engine) | Clients pull for writes that cannot change their results | Open; revisit before Phase 5, with empty pulls measured |
| [Persist views](#persist-views) | Pulls after a restart, or on a stateless backend, resend every record | Full-snapshot pulls measured as too large |
| [Pull after push](#pull-after-push) | A pusher depends on a poke to clear its pending mutation | A custom remote or engine that cannot poke the pusher |
| [Actor per room](#actor-per-room) | No supported way to run Tandem in Durable Objects or Rivet actors that each own a room's SQLite | The shared-database plan ships, and an app asks for actors |
| [D1 behind stateless Workers](#d1-behind-stateless-workers) | Workers sharing one D1 database can lose updates, since D1 has no interactive transactions | An app needs one shared D1 database rather than a database per object |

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

## Actor per room

**Problem.** In this shape, each Durable Object or Rivet actor owns one room's data in its own SQLite and runs backend, engine, and storage together. Tandem has no adapter for it. The Cloudflare example holds SSE streams, which keep its object awake, and decodes requests by hand ([[examples/cloudflare/apps/server/src/index.ts]]); Rivet has no guide.

**Why it is separate.** The actor is single-threaded, so it needs none of [Phase 4](04-phase-4-stateless-backend.md)'s concurrency work; the bundle `TandemServer` already fits. Its hard parts are its own:

- How a client that needs several rooms at once syncs them: one `TandemClient` per room, or one client over several rooms.
- Hibernation drops the engine's memory, so windows must be stored with [views](#persist-views).
- The room is the actor ID, chosen by the app's routing, so Tandem needs no rooms or channels concept.

**Change.** A storage adapter over object SQLite (`ctx.storage.sql`, `transactionSync`), a Durable Object adapter with hibernatable WebSockets, and a `tandemActor` for Rivet with push and pull actions and pokes sent as actor events.

## D1 behind stateless Workers

**Problem.** Workers that share one D1 database run pushes at once, and D1 cannot hold a transaction open while a mutator reads and decides, so Phase 4's snapshot isolation cannot run on it. Two pushes that read the same row can lose an update.

**Change.** Workers forward pushes for a D1 database to one single-writer Durable Object, which runs mutations one at a time and commits each with `db.batch([...])`. Pulls stay in any Worker, reading one batch as one snapshot. D1 already runs one database's queries one at a time, so the extra hop costs latency, not throughput.

**Rejected: check-and-commit.** Each mutation records the collection versions it read and commits in a batch that aborts if any changed. It would run on D1 without a single writer, but it only protects reads made through Tandem, so a mutator that reads with Drizzle, Kysely, or raw SQL loses the guarantee silently. It also adds a version write to every commit on every database.
