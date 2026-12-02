# Phase 4: Stateless backend

## Problem

Every request for a data scope must reach one long-lived process ([[docs/existing-api-server.md]]), because `TandemServer` keeps state in memory between requests. Vercel, Netlify, and Lambda run each request on whichever instance is free and keep no memory between requests, so Tandem cannot run there today. Apps on those hosts with Postgres are a large share of the people who could use Tandem.

If two instances served the same data as Tandem works today, two things go wrong. Two mutators read the same row at once and one update is lost, because only the in-process run queue keeps mutators serial. And a pull can read a mutation's acknowledgement without its writes, so the client drops its pending write and shows old data.

## Change

`TandemBackend` stops keeping anything between requests. Earlier phases remove most of its in-memory state; this phase removes the rest.

## Where each piece of state goes

Every field `TandemServer` kept in memory before this plan, and the phase that removes it from the backend:

| In memory today | Why it blocks many instances | Removed in |
| --- | --- | --- |
| SQL client acks (`InMemoryTupleStorage` in SQL storage) | A retry on another instance applies the mutation twice | [Phase 1](01-phase-1-durable-acks.md): `tandem_clients` |
| `instanceId`, `commitCount`, `lastWrites`, live buffers | Revisions and appends only make sense inside one process | [Phase 2](02-phase-2-dataless-pokes.md): deleted |
| Connections, read dependencies, whom to poke (`syncClients`) | Only the instance holding a connection can poke it | [Phase 3](03-phase-3-split.md): moved to `TandemSyncEngine` |
| Each client's cookie and view (`views`) | A pull on another instance cannot diff | This phase: every pull returns a full snapshot (`reset`); storing views is [deferred](06-deferred.md#persist-views) |
| Run queue (`run`) | Two instances run mutators at once and lose updates | This phase: snapshot-isolation transactions, retried on conflict |
| Separate reads of acks and records | A pull during a push can see the ack without the writes | This phase: one snapshot read per pull |
| `directMutationId` for server-owned mutations | Two instances count from 0, so `afterCommit` sees repeated IDs | This phase: a random ID per call |

`subscribe` (server-side reactive queries) stays, but it only sees commits made through its own instance, and its docs say so. The engine is not stateless; [Phase 5](05-phase-5-remote-engine.md) runs it in a long-lived process. Full-snapshot pulls cost more bytes than diffs for large windows; that is the trigger for [persisting views](06-deferred.md#persist-views).

## Conflicting writes across instances

Each push runs every mutation in its own transaction at snapshot isolation: Postgres `REPEATABLE READ`, MySQL `SERIALIZABLE` (InnoDB's `REPEATABLE READ` does not abort conflicting updates), and SQLite and libSQL as they are, since they allow one writer at a time. When two transactions write the same row, the database aborts one, and the backend reruns that mutation from the start. This is what [Replicache requires](https://doc.replicache.dev/concepts/db-isolation-level) of its push and pull endpoints, and it needs no lock, table, or scope from the app: writes to different records run in parallel.

```services diff [Two function instances append to the same reply]
 service A "Function instance A"
 service B "Function instance B"
 service DB "Postgres"
   state reply = "Hel"

 start "Both instances run appendReply() on the same record"
   > Snapshot isolation aborts the second writer of a row; the backend retries it on fresh data.

 step "Both read and write"
-  A -> DB: read reply ("Hel")
-  B -> DB: read reply ("Hel")
-  A -> DB: write "Hello"
-  B -> DB: write "Hel!"
-  DB.reply = "Hel!" (A's text lost)
+  A -> DB: begin repeatable read; read "Hel"; write "Hello"
+  B -> DB: begin repeatable read; read "Hel"; write "Hel!" (waits on A's row)
+  A -> DB: commit
+  DB.reply = "Hello"
+  DB -> B: could not serialize access; rollback
+  B -> DB: retry: read "Hello"; write "Hello!"; commit
+  DB.reply = "Hello!"
```

The same rule protects acknowledgements. Two retries of one mutation on two instances both write the client's `tandem_clients` row, so one aborts, and on its rerun it reads the new `last_mutation_id` and skips the mutation.

## Storage transactions

Storage gains one optional method. Mutators still read their own staged writes, because each transaction gets a fresh tuple database over the transaction's connection.

```ts [Storage API addition (proposed)]
interface TandemBackendStorageApi<Schema> {
	// scan, commit, close as today
	/**
	 * Runs fn in one transaction at snapshot isolation or stronger. Rejects
	 * with a conflict error the backend can retry when the database aborts it.
	 */
	transaction?<T>(fn: (tx: TandemBackendStorageApi<Schema>) => Promise<T>): Promise<T>
}
```

```callstack [Push and pull without memory]
 TandemBackend.applyMutator(clientId, mutationId, call) [[packages/backend/src/TandemBackend.ts#TandemBackend.applyMutator]]
-└── run(...) # in-process queue
+└── retry on conflict, up to a limit:
+    └── storage.transaction((tx) =>
+        ├── lastMutationId = read tandem_clients # skip if already applied
+        ├── authorize and run the mutator against tx
+        └── commit records and tandem_clients ) # aborts if another commit wrote these rows
 engine.commit(collections, pusher) # once, after the transaction commits
 afterCommit(args, ctx) # once, after the transaction commits

 TandemBackend.readPull(args) [[packages/backend/src/TandemBackend.ts#TandemBackend.readPull]]
+├── storage.transaction((tx) => read tandem_clients and the scan window) # one snapshot
 ├── patch = { reset: true, set: every record in the window }
 └── engine.setWindow(clientId, window)
```

A retried mutator runs again from the start, so it must not have effects outside its transaction; `afterCommit` hooks and pokes run only after the commit that succeeds. Server-owned mutations (`backend.mutate`) use the same transaction and retry, and their context gets a random mutation ID instead of an instance counter. Storage without `transaction`, such as the JSON file, keeps the run queue and needs one process for its data, as today.

`transaction` must be interactive: the mutator reads, decides, and writes while the transaction stays open. Postgres (including Neon's WebSocket `Pool`), MySQL, and libSQL support that. D1 and Neon's HTTP `neon()` driver do not; they only commit a batch whose statements are all known before it is sent ([D1 `batch()`](https://developers.cloudflare.com/d1/worker-api/d1-database), [Neon HTTP transactions](https://neon.com/docs/serverless/serverless-driver)). Their adapters leave `transaction` out, so they stay one process per database, and [D1 behind stateless Workers](06-deferred.md#d1-behind-stateless-workers) is deferred.

What this does not prevent: two mutators that each read one record and write the other ("write skew") can both commit. Replicache accepts the same limit; `SERIALIZABLE` on Postgres would close it at the cost of more retries.

## Phase goals

1. **Many instances, one database.** A pool of backend instances over one Postgres or MySQL database, with requests spread at random, gives the same results as one instance, and concurrent appends to one record lose no text.
2. **No state between requests.** A test creates a fresh `TandemBackend` for every request and gets the same client state as one long-lived instance.
3. **Pulls never tear.** A pull that runs during a push either includes the mutation's writes with its acknowledgement, or neither.
4. **Verification.** The backend test suite runs against three instances over PGlite. `dst/` adds a multi-instance backend mode with crashes mid-transaction and checks per-record histories against a serial model, so a lost update fails the run. A test that removes the retry, or lowers Postgres to `READ COMMITTED`, must fail.
