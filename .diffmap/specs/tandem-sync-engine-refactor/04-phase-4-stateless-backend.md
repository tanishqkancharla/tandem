# Phase 4: Stateless backend

## Problem

Every request for a scope must reach one long-lived process ([[docs/existing-api-server.md]]), because `TandemServer` keeps state in memory between requests. Vercel, Netlify, and Lambda run each request on whichever instance is free and keep no memory between requests, so Tandem cannot run there today. Apps on those hosts with Postgres are a large share of the people who could use Tandem.

If two instances served one scope as Tandem works today, two things go wrong. Two mutators read the same row at once and one update is lost, because only the in-process run queue keeps mutators serial. And a pull can read a mutation's acknowledgement without its writes, so the client drops its pending write and shows old data.

## Change

`TandemBackend` stops keeping anything between requests. Earlier phases remove most of its in-memory state; this phase removes the rest.

## Where each piece of state goes

Every field [[packages/server/src/TandemServer.ts#TandemServer]] keeps in memory today, and the phase that removes it from the backend:

| In memory today | Why it blocks many instances | Removed in |
| --- | --- | --- |
| SQL client acks (`InMemoryTupleStorage` in [[packages/server/src/storage/TandemServerSqlStorage.ts#TandemServerSqlStorage]]) | A retry on another instance applies the mutation twice | [Phase 1](01-phase-1-durable-acks.md): `tandem_clients` |
| `instanceId`, `commitCount`, `lastWrites`, live buffers | Revisions and appends only make sense inside one process | [Phase 2](02-phase-2-dataless-pokes.md): deleted |
| Connections, read dependencies, whom to poke (`syncClients`) | Only the instance holding a connection can poke it | [Phase 3](03-phase-3-split.md): moved to `TandemSyncEngine` |
| Each client's cookie and view (`syncClients`) | A pull on another instance cannot diff | This phase: every pull returns a full snapshot (`reset`); storing views is [deferred](06-deferred.md#persist-views) |
| Run queue (`run`) | Two instances run mutators at once and lose updates | This phase: `tandem_scopes` row lock |
| Separate reads of acks and records | A pull during a push can see the ack without the writes | This phase: snapshot read |
| `directMutationId` for server-owned mutations | Two instances count from 0, so `afterCommit` sees repeated IDs | This phase: a random ID per call |

`subscribe` (server-side reactive queries) stays, but it only sees commits made through its own instance, and its docs say so. The engine is not stateless; [Phase 5](05-phase-5-remote-engine.md) runs it in a long-lived process. Full-snapshot pulls cost more bytes than diffs for large windows; that is the trigger for [persisting views](06-deferred.md#persist-views).

## Serial mutators across instances

```services diff [Two function instances push at the same time]
 service A "Function instance A"
 service B "Function instance B"
 service DB "Postgres"
   state counter = 3

 start "Both instances run increment() for the same scope"
   > A row lock taken first in each transaction makes commits serial, as the run queue did inside one process.

 step "Both read and write"
-  A -> DB: read counter (3)
-  B -> DB: read counter (3)
-  A -> DB: write counter = 4
-  B -> DB: write counter = 4
-  DB.counter = 4 (one increment lost)
+  A -> DB: begin; lock tandem_scopes row
+  B -> DB: begin; lock tandem_scopes row (waits)
+  A -> DB: read 3, write 4 and tandem_clients; commit
+  DB.counter = 4
+  B -> DB: lock granted; read 4, write 5 and tandem_clients; commit
+  DB.counter = 5
```

## Storage transactions

Storage gains two optional methods. Mutators still read their own staged writes, because each transaction gets a fresh tuple database over the locked connection.

```ts [Storage API additions (proposed)]
interface TandemBackendStorageApi<Schema> {
	// scan, commit, close as today
	/** Runs fn in one transaction holding the scope's row lock. */
	transaction?<T>(scope: string, fn: (tx: TandemBackendStorageApi<Schema>) => Promise<T>): Promise<T>
	/** Runs fn in one REPEATABLE READ snapshot, so acks and records agree. */
	readTransaction?<T>(fn: (tx: TandemBackendStorageApi<Schema>) => Promise<T>): Promise<T>
}
```

```callstack [Push and pull without memory]
 TandemBackend.applyMutator(clientId, mutationId, call) [[packages/server/src/TandemServer.ts#TandemServer.applyMutator]]
-└── run(...) # in-process queue
+└── storage.transaction(scope, (tx) =>
+    ├── lastMutationId = read tandem_clients # serial for this scope
+    ├── authorize and run the mutator against tx
+    └── commit records and tandem_clients ) # commit releases the lock
 engine.commit(collections, pusher) # after the transaction commits

 TandemBackend.readPull(args) [[packages/server/src/TandemServer.ts#TandemServer.readPull]]
+├── storage.readTransaction((tx) => read tandem_clients and the scan window)
 ├── patch = { reset: true, set: every record in the window }
 └── engine.setWindow(clientId, window)
```

`tandem_scopes` holds one row per scope, added as migration `0002_scopes` under the rules in [Tandem's tables](07-tandems-tables.md). Server-owned mutations (`backend.mutate`) take the same lock, and their context gets a random mutation ID instead of an instance counter. Storage without these methods, such as D1 and the JSON file, keeps the run queue and needs one process per scope, as today.

## Phase goals

1. **Many instances, one scope.** A pool of backend instances over one Postgres database, with requests spread at random, gives the same results as one instance.
2. **No state between requests.** A test creates a fresh `TandemBackend` for every request and gets the same client state as one long-lived instance.
3. **Pulls never tear.** A pull that runs during a push either includes the mutation's writes with its acknowledgement, or neither.
4. **Verification.** The backend test suite runs against three instances over PGlite. `dst/` adds a multi-instance backend mode with crashes mid-transaction and checks per-record histories against a serial model, so a lost update fails the run.
