# Phase 4: Stateless backend ✅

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
| Each client's cookie and view (`views`) | A pull on another instance cannot diff | Kept as a cache keyed by cookie: a pull whose cookie this instance did not issue gets a full snapshot (`reset`); storing views is [deferred](09-deferred.md#persist-views) |
| Run queue (`run`) | Two instances run mutators at once and lose updates | This phase: snapshot-isolation transactions, retried on conflict |
| Separate reads of acks and records | A pull during a push can see the ack without the writes | This phase: one snapshot read per pull |
| `directMutationId` for server-owned mutations | Two instances count from 0 | Unchanged: the counter is paired with a random per-instance `clientId`, so the pair `afterCommit` sees never repeats |

`subscribe` (server-side reactive queries) stays in this phase, but it only sees commits made through its own instance, and its docs say so; [Phase 5](05-phase-5-backend-cleanup.md) removes it. The engine is not stateless; [Phase 8](08-phase-8-hosted-engine.md) hosts it as its own service. Pulls that land on a different instance than the last one cost a full snapshot; when that is measured as too large, it is the trigger for [persisting views](09-deferred.md#persist-views).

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

```ts [Storage API addition]
interface TandemBackendStorageApi<Schema> {
	// scan, commit, close as today
	/**
	 * Runs fn in one transaction at snapshot isolation or stronger. Rejects
	 * with a conflict error the backend can retry when the database aborts it.
	 */
	transaction?<T>(
		fn: (tx: TandemBackendStorageApi<Schema>) => Promise<T>,
		options: { readOnly: boolean },
	): Promise<T>
}
```

[What changed in each API](#what-changed-in-each-api) follows each call through the code as built.

A retried mutator runs again from the start, so it must not have effects outside its transaction; `afterCommit` hooks and pokes run only after the commit that succeeds. Server-owned mutations (`backend.mutate`) use the same transaction and retry; a retry keeps their mutation ID. Storage without `transaction`, such as the JSON file, keeps the run queue and needs one process for its data, as today.

`transaction` must be interactive: the mutator reads, decides, and writes while the transaction stays open. Postgres (including Neon's WebSocket `Pool`), MySQL, and libSQL support that. D1 and Neon's HTTP `neon()` driver do not; they only commit a batch whose statements are all known before it is sent ([D1 `batch()`](https://developers.cloudflare.com/d1/worker-api/d1-database), [Neon HTTP transactions](https://neon.com/docs/serverless/serverless-driver)). Their adapters leave `transaction` out, so they stay one process per database, and [D1 behind stateless Workers](09-deferred.md#d1-behind-stateless-workers) is deferred.

What this does not prevent: two mutators that each read one record and write the other ("write skew") can both commit. Replicache accepts the same limit; `SERIALIZABLE` on Postgres would close it at the cost of more retries.

## Phase goals

1. **Many instances, one database.** A pool of backend instances over one Postgres or MySQL database, with requests spread at random, gives the same results as one instance, and concurrent appends to one record lose no text.
2. **No state between requests.** A test creates a fresh `TandemBackend` for every request and gets the same client state as one long-lived instance.
3. **Pulls never tear.** A pull that runs during a push either includes the mutation's writes with its acknowledgement, or neither.
4. **Verification.** The backend test suite runs against three instances over PGlite. `dst/` adds a multi-instance backend mode with crashes mid-transaction and checks per-record histories against a serial model, so a lost update fails the run. A test that removes the retry, or lowers Postgres to `READ COMMITTED`, must fail.

## Result

Committed locally in `c149241`, not pushed. With Postgres or MySQL storage, any number of `TandemBackend` instances can share one database, including a fresh one per request. Storage without transactions (JSON file, D1, custom adapters) keeps the in-process queue, as before.

Every new test runs against real Postgres 17 and MySQL 8.4, in [[c149241:packages/server/test/TandemServerSqlDrivers.spec.ts#L208-L438]]. "Before" is `e2c2ad0` with the same tests.

| Check | Before (`e2c2ad0`) | After (`c149241`) |
| --- | --- | --- |
| 3 backends, each with its own one-connection pool, 30 clients append one letter each to one row | Each database kept about 11 of 30 letters | All 30 letters, both databases, 10 of 10 runs |
| The same mutation pushed to two backends at once | One push errors | Both return `{ ok: true }`; the letter is appended once |
| 40 pushes on one backend while another pulls in a loop | Pulls return records without their acknowledgement (`ack 0, records 1`) | Every pull's records match its acknowledgement exactly |
| A fresh backend for each of 3 pushes, a retry, and a pull | Same state as one backend | Same state as one backend |
| Retry removed (1 attempt) | n/a | Appends and the two-backend retry fail |
| Postgres at `READ COMMITTED` | n/a | Appends and the snapshot pull fail |
| MySQL writes at `REPEATABLE READ` | n/a | Appends fail, which is why MySQL writes use `SERIALIZABLE` |
| DST, 100 seeds, 5 clients, 20% faults, 3% crashes | 92 ok, 8 ordinary-checkpoint mismatches | Same outcome on the same seeds and the same poke count; pull and callback counters move by about 2%, most likely because `setWindow` now runs before the pull's read |

Attempts per push under the 30-writer test, over 5 runs: Postgres needed at most 8 and MySQL at most 6 of the 10 allowed. Without the backoff between attempts, 3 pushes needed all 10. All suites pass: core 173, server 126 (Postgres and MySQL included), sync 11, DST 144, and the example tests.

A review subagent found two P0s, both fixed in `c149241` with a test that fails without the fix:

- A SQL error inside a transaction looked up Tandem's migrations through the pool while the transaction still held its connection. With small or per-process pools, every connection ended up waiting for another, and pushes hung forever. Transaction failures now check migrations after the rollback.
- Pushes wrote through a fresh tuple database per attempt, so a server transaction from `transact()` that had read the same record committed over them. Each successful attempt now records its writes in the shared database's conflict log, and that commit rejects as before.

Differences from the plan:

- **Views stay, as a cache keyed by cookie.** A view only describes what one pull sent, so it is correct on any instance that issued the client's current cookie; a cookie from another instance gets a full snapshot. Dropping them would make every pull resend every record for no correctness gain.
- **`directMutationId` is unchanged.** Server-owned mutations pair it with a random per-instance `clientId`, so the IDs `afterCommit` sees already never repeat.
- **`setWindow` runs inside the pull's transaction, before its first read.** Postgres and InnoDB take the snapshot at the first read, so a commit the snapshot misses still pokes the client for its new window. As a cost, an invalid window reaches the engine, which then pokes that client on every commit until its next valid pull.
- **Retries wait a random time that doubles per attempt**, up to about 0.5 s before the tenth.
- **MySQL pulls use `REPEATABLE READ READ ONLY`**, a consistent snapshot without the shared locks `SERIALIZABLE` reads take.
- **`backend.commit(transact())` is still not isolated across instances.** It keeps the queue and its in-process conflict check; the docs point server code that reads before it writes to named mutators.

Not done, from the review's P1 and P2 findings:

- A storage with both `transaction` and `subscribe` would see the backend's own commits as foreign and poke everyone; no adapter has both. [Phase 5](05-phase-5-backend-cleanup.md) removes `storage.subscribe`.
- A unique violation of an app-owned constraint is retried 10 times before the push returns `unavailable`.
- MySQL lock-wait timeouts are not retried.
- Backoff uses `Math.random`, not the backend's `rng`.

## What changed in each API

Each stack follows one call an app makes, before (`-`) and after (`+`). Rows marked with a space did not change.

```callstack [backend.push(args, options)]
 response = TandemBackend.push(args, options) [[c149241:packages/backend/src/TandemBackend.ts#L472-L480]]
-└── run queue: applyPush(clientId, mutations) [[e2c2ad0:packages/backend/src/TandemBackend.ts#L550-L628]]
+└── applyPush(clientId, mutations) [[c149241:packages/backend/src/TandemBackend.ts#L663-L689]] # no queue with transactional storage
     └── for each mutation:
-        ├── lastMutationId = read tandem_clients # its own query
-        └── applyMutator: run, stage ack, commitTransaction
-            └── storage.commit(writes); engine.commit(collections, clientId) # poke inside the queue
+        ├── atomically((db) => applyMutation(...)) [[c149241:packages/backend/src/TandemBackend.ts#L513-L576]]
+        │   └── up to 10 attempts:
+        │       ├── storage.transaction(fn, { readOnly: false }) # Postgres repeatable read, MySQL serializable
+        │       │   └── applyMutation(db) [[c149241:packages/backend/src/TandemBackend.ts#L696-L750]]
+        │       │       ├── lastMutationId = read tandem_clients # in the transaction
+        │       │       ├── skip, gap, or run authorize and the mutator, or reject
+        │       │       └── commit records and ack into the open transaction
+        │       ├── ok: log writes for raw transactions, emit to server subscriptions
+        │       └── TandemStorageConflictError: wait 0 to 2^attempt ms, run again
+        ├── announce(collections, clientId) [[c149241:packages/backend/src/TandemBackend.ts#L579-L588]] # after commit
+        └── afterCommit(args, ctx) # once, after commit
```

```callstack [backend.pull(args)]
 response = TandemBackend.pull(args) [[c149241:packages/backend/src/TandemBackend.ts#L482-L487]]
-└── run queue: readPull(args) [[e2c2ad0:packages/backend/src/TandemBackend.ts#L758-L814]]
-    ├── lastMutationId = read tandem_clients # one query
-    ├── records = executeScanWindowAsync(window) # more queries, later
-    ├── patch = diff against the cookie's view
-    └── engine.setWindow(clientId, window) # after the read
+└── readPull(args) [[c149241:packages/backend/src/TandemBackend.ts#L891-L957]]
+    ├── atomically(..., pull) # storage.transaction(fn, { readOnly: true })
+    │   ├── engine.setWindow(clientId, window) [[c149241:packages/backend/src/TandemBackend.ts#L909]] # before the snapshot
+    │   ├── lastMutationId = read tandem_clients
+    │   └── records = executeScanWindowAsync(window) # same snapshot
+    ├── patch = diff against the view, if this instance issued the cookie; else reset
+    └── views[clientId] = { cookie, records } [[c149241:packages/backend/src/TandemBackend.ts#L950]]
```

```callstack [backend.mutate.name(args)]
-runNamedMutator(name, args) [[e2c2ad0:packages/backend/src/TandemBackend.ts#L394-L431]]
-└── run queue: authorize, run, commitTransaction → engine.commit(collections, undefined)
+runNamedMutator(name, args) [[c149241:packages/backend/src/TandemBackend.ts#L421-L462]]
+├── atomically((db) => authorize, run, commit, "commit") # same transaction and retry as a push
+├── announce(collections, undefined)
+└── afterCommit(args, ctx) # mutationId kept across retries
```

```callstack [new TandemServerPostgresStorage / TandemServerMysqlStorage]
 TandemServerSqlStorage({ dialect, query, commit, transaction }) [[c149241:packages/backend/src/storage/TandemServerSqlStorage.ts#L179-L203]]
+├── transaction(fn, { readOnly }) # only when the adapter passes one
+│   ├── fn(storage whose scan and commit run in the open transaction)
+│   └── on a SQL error: roll back, then name missing migrations
 └── kyselyToTandemSqlExecution(database, dialect) [[c149241:packages/backend/src/storage/kyselyToTandemSqlExecution.ts#L54-L77]]
+    └── transaction: isolation by dialect; 40001, 40P01, 23505, ER_LOCK_DEADLOCK, ER_DUP_ENTRY → TandemStorageConflictError [[c149241:packages/backend/src/storage/kyselyToTandemSqlExecution.ts#L15-L32]]
```

## Commit summary

`c149241` Let several backends share a Postgres or MySQL database

1. **Storage contract.** `TandemBackendStorageApi` gains optional `transaction(fn, { readOnly })` and the exported `TandemStorageConflictError` ([[c149241:packages/backend/src/storage/TandemBackendStorage.ts]]).
2. **SQL adapters.** `TandemServerSqlStorage` accepts a `transaction` callback and binds scans and commits to it; Postgres and MySQL adapters pass one built on Kysely that picks the isolation level and classifies conflicts. D1 passes none.
3. **Backend.** `atomically` runs each mutation, server-named mutation, and pull in one storage transaction over a fresh tuple database, retries conflicts with backoff, and falls back to the queue without transactions. Pokes and `afterCommit` move after the commit; `setWindow` moves before the pull's first read.
4. **Tests.** Six tests in "backends sharing the database" run on Postgres and MySQL; D1 skips them.
5. **Docs.** [[c149241:docs/sql.md]] explains sharing a database, isolation, retries, and their limits; the server, Postgres, MySQL, and custom storage pages point to it.

```changes
c149241
packages/backend/src/TandemBackend.ts
packages/backend/src/storage/TandemBackendStorage.ts
packages/backend/src/storage/TandemServerSqlStorage.ts
packages/backend/src/storage/kyselyToTandemSqlExecution.ts
packages/server/test/TandemServerSqlDrivers.spec.ts
docs/sql.md
docs/server.md
```
