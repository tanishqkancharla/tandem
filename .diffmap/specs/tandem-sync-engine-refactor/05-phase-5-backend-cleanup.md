# Phase 5: Backend API cleanup

## Problem

After [Phase 4](04-phase-4-stateless-backend.md), `TandemBackend` keeps nothing between requests that affects correctness, but its public API still has four things that do not fit a set of stateless helpers:

1. **`backend.subscribe`** runs server-side reactive queries ([[packages/backend/src/TandemBackend.ts#TandemBackend.subscribe]]). A subscription lives in one instance's memory and only sees commits made through that instance, so on serverless backends it silently misses most writes.
2. **`storage.subscribe` → `engine.invalidateAll()`** lets a storage report outside writes, after which the engine pokes every client ([[packages/backend/src/TandemBackend.ts#L367-L371]]). No built-in adapter implements it. It also conflicts with `transaction`: the backend's own commits look like outside writes. Database change notifications will be designed from scratch later ([deferred](09-deferred.md#database-change-notifications)).
3. **Storage names** say `Server` or `Backend` (`TandemBackendStorageApi`, `TandemServerPostgresStorage`). "Storage" on its own should mean Tandem's storage, as opposed to client storage, and in [Phase 8](08-phase-8-hosted-engine.md) the engine keeps its state through the same interface.

4. **`transaction`'s contract is loose.** The backend queues writes when storage has no `transaction` ([[packages/backend/src/TandemBackend.ts#L517]]) and runs concurrent writers when it does, so `transaction` must mean "isolates concurrent writers". Its doc comment only asks for snapshot isolation, and its callback receives a whole storage, including `transaction` and `close`, which make no sense inside a transaction.

All four are public API, so they change before the split ships.

## Change

Remove `subscribe` and the storage hook. Name storage without a side, and make the interface generic over the tuples it holds, so app data and engine state can use it. Define `transaction` as the guarantee itself: storage implements it only when it isolates concurrent writers, and its callback gets only `scan` and `commit`.

```callstack [new TandemBackend(args)]
 TandemBackend.constructor(args) [[packages/backend/src/TandemBackend.ts#TandemBackend.constructor]]
 ├── database = AsyncTupleDatabase(storage)
-└── storage.subscribe?(() => engine.invalidateAll()) # pokes every client on an outside write
```

```diff [Renames, client side unchanged]
- TandemBackendStorageApi<Schema>        + TandemStorageApi<Tuple>       // in tandem-core, so the engine can import it
- TandemTuple<Schema>                    + TandemStorageTuple<Schema>    // app records and Tandem's metadata
- TandemClientTuple  (backend)           + TandemClientAckTuple          // ["client", id] → { lastMutationId }
- TandemServerSqlStorage                 + TandemSqlStorage
- TandemServerPostgresStorage            + TandemPostgresStorage
- TandemServerMysqlStorage               + TandemMysqlStorage
- TandemServerD1Storage                  + TandemD1Storage
- TandemServerJsonFileStorage            + TandemJsonFileStorage
+                                        + TandemMemoryStorage<Tuple>    // any tuples, in memory
  TandemStorageTransactionOptions, TandemStorageConflictError            // already follow the rule
  TandemClientStorageApi, TandemClientStorage, TandemClientTuple          // client storage keeps "Client"
```

The core's `TandemClientTuple` means "a tuple in client storage", so the backend's acknowledgement tuple, which used the same name for something else, becomes `TandemClientAckTuple`.

```ts [The shared interface (proposed)]
// @tanishqkancharla/tandem-core
interface TandemStorageReadWrite<Tuple extends KeyValuePair> {
	/** Reads the current data. */
	scan(args?: ScanStorageArgs): Promise<Tuple[]>
	/** Applies all writes together, or none. */
	commit(writes: WriteOps<Tuple>): Promise<void>
}

interface TandemStorageApi<Tuple extends KeyValuePair> extends TandemStorageReadWrite<Tuple> {
	/**
	 * Only for storage that isolates concurrent writers: snapshot isolation or
	 * stronger, rejecting conflicts with TandemStorageConflictError. Leave it out
	 * otherwise; do not emulate it. Without it, every write must go through one
	 * TandemBackend instance.
	 */
	transaction?<T>(
		fn: (tx: TandemStorageReadWrite<Tuple>) => Promise<T>,
		options: TandemStorageTransactionOptions,
	): Promise<T>
	close(): Promise<void>
}

// The backend stores app records and acknowledgements
type TandemBackendArgs<Schema> = { storage: TandemStorageApi<TandemStorageTuple<Schema>> /* ... */ }
```

| Storage | `transaction` | Concurrent writers |
| --- | --- | --- |
| Postgres, MySQL | An interactive database transaction | Any number of backend instances |
| D1, JSON file, memory | Left out; `commit` is an atomic batch | One backend instance, which queues writes |

The backend keeps Phase 4's two paths, and both say what they do: `transaction` with retry when storage has it, otherwise its queue over `scan` and `commit`. With `transaction`, `backend.query` also reads one snapshot, and `backend.commit(transact())` runs in a storage transaction, which closes that [Phase 4 follow-up](09-deferred.md#phase-4-follow-ups) on Postgres and MySQL.

SQL adapters map each tuple to a table through the app's schema, so they implement only `TandemStorageApi<TandemStorageTuple<Schema>>`. `TandemMemoryStorage` holds any tuples, which is what the engine uses in Phase 8.

## Phase goals

1. **Storage reads as one concept.** A developer configures storage without a server or backend prefix, and the same names work with `TandemServer` and `TandemBackend`:

   ```ts
   const storage = new TandemPostgresStorage({ schema, database: pool })
   await storage.migrate()
   const backend = new TandemBackend({ schema, relations, storage, mutators })
   ```

2. **No API that only works on one instance.** `backend.subscribe` and `server.subscribe` no longer exist, and a call is a type error. `backend.query` stays, since it is a one-time read. Server code that needs to react to changes runs a headless `TandemClient`, as in the agent chat guide ([[docs/agent-chat.md]]).
3. **No storage notifications.** A custom storage with a `subscribe` method is a type error, and the docs say outside writes reach clients on their next pull. The limitation in [[docs/server.md#L221]] becomes one sentence.
4. **The contract is explicit.** `transaction`'s doc comment states the guarantee, and the storage docs say what leaving it out means for deployment: one backend instance, with background jobs routed through it. A transaction callback cannot call `transaction` or `close`; doing so is a type error.
5. **Verification.** Type tests cover the new names and the removed methods. Every suite passes after the rename, including DST and the example browser tests. The docs and examples use only the new names.
