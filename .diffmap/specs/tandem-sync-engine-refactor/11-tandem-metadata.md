# Tandem's metadata

Besides the app's records, Tandem needs a little state of its own to sync correctly: which mutations each client has had applied, which of its own tables a database has, and what each client last pulled. This page lists each piece, where it is stored, and how pushes and pulls use it. [Tandem's tables](10-tandems-tables.md) covers how apps install the tables.

| Metadata | Stored in | Status | Used by |
| --- | --- | --- | --- |
| [Last applied mutation per client](#last-applied-mutation-per-client) | `tandem_clients` | Built ([Phase 1](01-phase-1-durable-acks.md)) | Every push and pull |
| [Applied Tandem migrations](#applied-tandem-migrations) | `tandem_migrations` | Built ([Phase 1](01-phase-1-durable-acks.md)) | `migrate()`, and error messages after a failed statement |
| [Concurrent writes](#concurrent-writes) | No table: transaction isolation | Built ([Phase 4](04-phase-4-stateless-backend.md)) | Every push, pull, and server mutation |
| [What each client last pulled](#what-each-client-last-pulled) | A cache in each backend instance; `tandem_client_views` if built | [Deferred](09-deferred.md#persist-views) | Pulls that send only changes |
| [Not stored in the database](#not-stored-in-the-database) | Engine storage, the client, or nowhere | | |

## Last applied mutation per client

Each client numbers its mutations 1, 2, 3, and keeps each one in its outbox until a pull says the server applied it. The server stores, per client, the highest mutation ID it has applied.

```sql [tandem_clients (0001_clients)]
create table if not exists tandem_clients (
	client_id varchar(255) primary key,
	last_mutation_id bigint not null,
	updated_at bigint not null -- milliseconds; written on every change, read by nothing yet
)
```

The backend sees it as the tuple `["client", clientId] → { lastMutationId }` ([[packages/backend/src/storage/TandemBackendStorage.ts#TandemClientTuple]]); SQL storage maps that tuple to the table like any app collection ([[packages/backend/src/storage/TandemServerSqlStorage.ts#L139-L153]]).

**How a push uses it.** Before each mutation, the backend reads the client's row. An ID at or below it is a retry and is skipped; an ID more than one above it is a gap the client must fill first. The new ID is staged in the same transaction as the mutation's record writes, so the records and the acknowledgement commit together or not at all.

```callstack [Push: deduplicate, apply, acknowledge]
 TandemBackend.applyPush(clientId, mutations) [[packages/backend/src/TandemBackend.ts#TandemBackend.applyPush]]
 └── for each mutation:
     ├── last = read tandem_clients[clientId] # 0 when there is no row
     ├── if mutation.id <= last: skip # a retry already applied
     ├── if mutation.id > last + 1: return mutation-gap
     ├── run the mutator or ops against tx
     ├── tx.set(["client", clientId], { lastMutationId: mutation.id })
     └── commit records and tandem_clients in one batch
```

A refused mutation (failed `authorize`, a mutator that throws, an unknown name) writes only this row. That still matters: it moves the client past the mutation, so it does not block later ones.

**How a pull uses it.** Every pull returns `lastMutationId`. The client drops outbox entries up to it and replays the rest over the pulled records.

```callstack [Pull: tell the client what was applied]
 TandemBackend.readPull(args) [[packages/backend/src/TandemBackend.ts#TandemBackend.readPull]]
 ├── lastMutationId = read tandem_clients[clientId]
 ├── records = read the scan window
 └── return { patch, cookie, lastMutationId }
     └── client: drop outbox ≤ lastMutationId, replay the rest
```

Today the backend reads the acknowledgement and the records in two reads, so a pull during a push could see the row without the writes; only the run queue prevents it. [Phase 4](04-phase-4-stateless-backend.md) puts both reads in one snapshot transaction.

Rows are never deleted. A client that clears its storage starts under a new client ID, so old rows only take space. `updated_at` exists so a later cleanup can remove clients idle for months.

## Applied Tandem migrations

```sql [tandem_migrations]
create table if not exists tandem_migrations (
	name varchar(255) primary key -- "0001_clients", ...
)
```

Each migration in [[packages/backend/src/storage/tandemMigrations.ts]] ends by inserting its name, unless the name is already there.

- **`storage.migrate()`** reads the names and runs only the migrations missing from the table.
- **After a failed statement**, storage reads the names. If any migration this code needs is missing, the error names it (`SQL storage is missing Tandem migrations 0001_clients; ...`). If the read fails too, the original error stands. Healthy requests never read this table.

## Concurrent writes

Only one mutator may change a given record at a time; otherwise two instances read the same old value and one update is lost. Inside one process the backend's run queue ensures this. [Phase 4](04-phase-4-stateless-backend.md) replaces it with no metadata at all: each mutation runs in a transaction at snapshot isolation, the database aborts the second of two transactions that write the same row, and the backend reruns it. Replicache's backends work the same way.

```callstack [Push across instances]
 retry on conflict:
 └── transaction at snapshot isolation
     ├── last = read tandem_clients[clientId]
     ├── run the mutator
     └── write records and tandem_clients[clientId] # the second writer of a row aborts
```

This also guards `tandem_clients`: two retries of one mutation on two instances both write the client's row, so one aborts and, rerun, skips the mutation.

## What each client last pulled

A pull with a recognized cookie sends only records that changed since that client's previous pull. To know what changed, the backend keeps, per client, the cookie it handed out (Replicache calls this a client view record) and a key and fingerprint for each record the pull returned ([[packages/backend/src/TandemBackend.ts#TandemBackend.readPull]]).

```callstack [Pull diff from the stored view]
 TandemBackend.readPull({ clientId, cookie, scanWindow })
 ├── previous = views[clientId] if its cookie matches, else none
 ├── records = read the scan window
 ├── set = records whose fingerprint differs from previous
 ├── remove = keys in previous but not in records
 ├── views[clientId] = { new cookie, key → fingerprint }
 └── return { patch: previous ? { set, remove } : { reset: true, set: records } }
```

This is in backend memory, not the database. It is lost on restart, and the bundle drops it when the client's last connection closes; the next pull then sends every record. On a stateless backend every pull is like that. Storing it in a `tandem_client_views` table (client, cookie, record key, fingerprint) is [deferred](09-deferred.md#persist-views) until full snapshots are measured as too large, because it adds a write per pull and a row per record per client.

## Not stored in the database

| State | Where it lives | Why not the database |
| --- | --- | --- |
| Connections | Sync engine memory | Only the process holding a stream can write to it |
| Each client's window | Engine storage, memory by default ([Phase 8](08-phase-8-hosted-engine.md)) | The engine does not need the app's database. After an engine restart, clients reconnect, the stream's `ready` event starts a pull, and the pull sets the window again. [Persistent engine storage](09-deferred.md#persistent-engine-storage) is deferred |
| Pull sequence numbers and recent commits ([Phase 8](08-phase-8-hosted-engine.md)) | Engine storage, memory by default | Only needed to order calls that arrive within seconds of each other |
| Server-run mutation IDs (`backend.mutate`) | Nowhere | A random ID per call in [Phase 4](04-phase-4-stateless-backend.md); they are not acknowledged to anyone |
| Commit revisions | Nowhere | Removed in [Phase 2](02-phase-2-dataless-pokes.md) |
| The client's replica, outbox, cookie, and mutation counter | The client (IndexedDB) | Each client owns them |
