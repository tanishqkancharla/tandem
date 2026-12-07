# Deferred work

Everything planned but not needed to ship the split. Each waits for its trigger: an observed problem that makes it worth building.

| Work | Problem it solves | Trigger |
| --- | --- | --- |
| [Database change notifications](#database-change-notifications) | Writes made outside Tandem reach clients only on their next pull | An app writes synced tables outside Tandem and needs those writes live |
| [Persistent engine storage](#persistent-engine-storage) | An engine that restarts or hibernates forgets every window | Durable Object hibernation, or more than one engine instance |
| [Scopes and engine routing](#scopes-and-engine-routing) | One engine serves every client of a deployment | One engine's connection count, or tenants that must be isolated |
| [Actor per room](#actor-per-room) | No supported way to run Tandem in Durable Objects or Rivet actors that each own a room's SQLite | The split ships, and an app asks for actors |
| [D1 behind stateless Workers](#d1-behind-stateless-workers) | Workers sharing one D1 database can lose updates, since D1 has no interactive transactions | An app needs one shared D1 database rather than a database per object |
| [What commits tell the engine](#what-commits-tell-the-engine) | Clients pull for writes that cannot change their results | Open; revisit before Phase 8, with empty pulls measured |
| [Persist views](#persist-views) | Pulls after a restart, or on a stateless backend, resend every record | Full-snapshot pulls measured as too large |
| [Pull after push](#pull-after-push) | A pusher depends on a poke to clear its pending mutation | A custom remote or engine that cannot poke the pusher |
| [Server-side reactive queries](#server-side-reactive-queries) | Server code cannot watch a query after [Phase 5](05-phase-5-backend-cleanup.md) removes `subscribe` | An app needs server reactions that a headless client cannot serve |
| [Engine protocol and hosted cloud](#engine-protocol-and-hosted-cloud) | Backend and engine must run the same Tandem version | A hosted engine, or engines upgraded separately from backends |
| [Phase 4 follow-ups](#phase-4-follow-ups) | Known limits of the shared-database transactions | Each item's own report |

## What commits tell the engine

**Open question.** After [Phase 3](03-phase-3-split.md), `engine.commit` receives only the collections a commit wrote, so the engine pokes every client whose window reads one of them. In a scope where clients watch different projects, a write to project A makes clients watching project B pull, and their pulls return nothing. Each wasted pull scans every row of each collection the window reads ([[packages/backend/src/storage/TandemServerSqlStorage.ts#TandemServerSqlStorage.scan]]).

Narrowing pokes needs more per write than a collection name, but the model is not settled. Matching each write's record key and before-and-after values against each client's queries ("exact pokes") is one candidate, and not the planned one: `before` costs a storage read per written record, and it puts record values in the engine. Revisit this before [Phase 8](08-phase-8-hosted-engine.md) sends commits over the network.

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
- Hibernation drops the engine's memory, so its windows need [persistent engine storage](#persistent-engine-storage).
- The room is the actor ID, chosen by the app's routing, which overlaps with [scopes](#scopes-and-engine-routing).

**Change.** A storage adapter over object SQLite (`ctx.storage.sql`, `transactionSync`), a Durable Object adapter with hibernatable WebSockets, and a `tandemActor` for Rivet with push and pull actions and pokes sent as actor events.

## D1 behind stateless Workers

**Problem.** Workers that share one D1 database run pushes at once, and D1 cannot hold a transaction open while a mutator reads and decides, so Phase 4's snapshot isolation cannot run on it. Two pushes that read the same row can lose an update.

**Change.** Workers forward pushes for a D1 database to one single-writer Durable Object, which runs mutations one at a time and commits each with `db.batch([...])`. Pulls stay in any Worker, reading one batch as one snapshot. D1 already runs one database's queries one at a time, so the extra hop costs latency, not throughput.

**Rejected: check-and-commit.** Each mutation records the collection versions it read and commits in a batch that aborts if any changed. It would run on D1 without a single writer, but it only protects reads made through Tandem, so a mutator that reads with Drizzle, Kysely, or raw SQL loses the guarantee silently. It also adds a version write to every commit on every database.

## Database change notifications

**Problem.** Pokes come only from commits made through `TandemBackend`. A write by a script, another service, or a SQL console reaches clients on their next fallback pull, up to 60 seconds later. [Phase 5](05-phase-5-backend-cleanup.md) removes the only hook for this, `storage.subscribe` → `engine.invalidateAll()`, because no adapter implemented it and it treated the backend's own commits as outside writes.

**Direction.** Notifications come from the database itself and go to the engine, so the app does not have to report its own writes. Since pokes carry no data, the engine only needs the collections a write touched.

```mermaid [Proposed shape]
flowchart LR
    W[Script or other service] -->|write| DB[(Your database)]
    DB -->|"changed: tasks"| E[TandemSyncEngine]
    E -->|poke| C[Clients reading tasks]
```

Open questions:

1. **Source.** Postgres triggers with `LISTEN/NOTIFY`, logical replication, or MySQL's binlog. Triggers are the simplest; replication sees every write but needs a replication slot and a long-lived reader.
2. **Mapping.** Turning a table name into a collection needs the schema, and the engine has only `relations` today.
3. **Duplicates.** A commit made through the backend arrives twice, once from `engine.commit` and once from the database. Extra pokes cost a pull each.
4. **Delivery.** Best-effort, with the fallback pull as backstop, or never missed.

## Persistent engine storage

**Problem.** [Phase 8](08-phase-8-hosted-engine.md) keeps the engine's windows, sequence numbers, and recent commits in `TandemMemoryStorage`. After a restart, clients rebuild windows by reconnecting and pulling, which is enough for one long-lived engine. It is not enough when the host evicts the engine often (Durable Object hibernation) or when several engine instances share clients.

**Change.** Pass another `TandemStorageApi<TandemSyncEngineTuple>`: Durable Object storage, or the app's database through a SQL adapter that maps engine tuples to a `tandem_engine_windows` table. Connections stay in memory either way.

## Scopes and engine routing

**Problem.** In [Phase 8](08-phase-8-hosted-engine.md) one engine holds every connection of a deployment. A scope, such as a workspace or room, would let a deployment run one engine per scope (for example one Durable Object each), which spreads connections and isolates tenants.

**Open questions.** What decides a client's scope; how the backend and client find the scope's engine; whether one client can read several scopes; and how auth tokens from [Phase 6](06-phase-6-auth.md) name the scope.

## Server-side reactive queries

**Problem.** [Phase 5](05-phase-5-backend-cleanup.md) removes `backend.subscribe`, because a subscription in one stateless instance misses other instances' commits. Server code that reacts to data runs a headless `TandemClient` instead.

**Change, if needed.** Run server subscriptions where commits are seen, which is the engine, or on top of [database change notifications](#database-change-notifications).

## Engine protocol and hosted cloud

**Problem.** The backend-to-engine and client-to-engine messages are internal: backend, engine, and client must run matching Tandem versions. A hosted Tandem engine, or engines upgraded on their own schedule, would make these messages a public contract.

**Change.** Version both protocols, and have the engine refuse or translate calls from versions it does not support.

## Phase 4 follow-ups

From the [Phase 4](04-phase-4-stateless-backend.md) review, each fixed when it is reported:

- A unique violation of an app-owned constraint is retried 10 times before the push returns `unavailable`.
- MySQL lock-wait timeouts are not retried.
- Retry backoff uses `Math.random`, not the backend's `rng`.
- Two mutators that each read one record and write the other ("write skew") can both commit. `SERIALIZABLE` on Postgres would close it at the cost of more retries.
- `backend.commit(transact())` is not isolated across instances on storage without `transaction`; [Phase 5](05-phase-5-backend-cleanup.md) runs it in a storage transaction where one exists.

