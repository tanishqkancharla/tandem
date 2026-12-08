# Split Tandem sync engine

Most apps have three parts: a frontend, a backend, and a database. Tandem should fit into each without replacing any of them. Before this plan, [[packages/server/src/TandemServer.ts#TandemServer]] did everything in one long-lived process, so every request for a data scope had to reach that process, and Tandem could not run on serverless backends such as Vercel, Netlify, or Lambda.

This plan splits Tandem into three pieces that match an app's parts, plus one stateful service:

- **`TandemClient`** embeds in the frontend. With React it is one context provider. This part is done.
- **`TandemBackend`** embeds in your backend and connects to your database. It keeps nothing between requests, so it is a set of API helpers. It stores Tandem's own data, such as which mutations each client has had applied, in your database.
- **`TandemSyncEngine`** holds each client's live connection and decides whom to poke after a commit. It is stateful. It can run as its own service, or inside a stateful backend as `TandemServer`, which bundles backend and engine in one process. Its own state goes in any Tandem storage, and for now that storage is memory.

```mermaid [The three parts and the engine]
flowchart LR
    subgraph Frontend
      C[TandemClient]
    end
    subgraph Backend[Your backend]
      B[TandemBackend]
    end
    DB[(Your database)]
    E[TandemSyncEngine]
    ES[(Engine storage: memory)]
    C -->|push, pull| B
    B -->|records, tandem_clients| DB
    B -->|setWindow, commit| E
    E --> ES
    C -->|connect| E
    E -->|poke| C
```

Two deployment shapes come out of this:

| Your backend | What you run |
| --- | --- |
| Long-lived (a Node or Bun server) | `TandemServer`: backend and engine in one process, as today |
| Serverless (Vercel, Netlify, Lambda) | `TandemBackend` in your functions, and the engine hosted as its own service |

## Decisions so far

| Question | Decision |
| --- | --- |
| Where the engine keeps its state | Behind the same storage interface the backend uses, so it can be your database, memory, or anything else. Memory for now, since the engine holds connections in memory anyway ([Phase 8](08-phase-8-hosted-engine.md)) |
| Pulls that only send changes | The simplest thing today: each backend instance caches the views it issued, and a pull it did not issue gets a full snapshot ([Phase 4](04-phase-4-stateless-backend.md)). Storing views is [deferred](09-deferred.md#persist-views) |
| Server-side reactive queries (`backend.subscribe`) | Dropped ([Phase 5](05-phase-5-backend-cleanup.md)) |
| Notifying the engine of writes made outside Tandem | Deferred, but planned to come from the database itself ([deferred](09-deferred.md#database-change-notifications)). The current storage hook is removed in [Phase 5](05-phase-5-backend-cleanup.md) |
| Scopes, Durable Objects, and actors | Deferred. One engine serves a deployment ([deferred](09-deferred.md#scopes-and-engine-routing)) |
| Authentication across the three parts | Proposed: the app writes one `authenticate(request)`; the backend binds client IDs to users and gives clients short-lived tickets for the hosted engine ([Phase 6](06-phase-6-auth.md)) |
| Backend integrations | A great developer experience on any backend framework, with idiomatic entry points for the common ones ([Phase 7](07-phase-7-backend-handlers.md)) |
| A versioned engine protocol or hosted cloud | Later ([deferred](09-deferred.md#engine-protocol-and-hosted-cloud)) |

## Implementation

Phases 1 to 3 are on `main`. Phases 4 and 5 are on the `phase-4-stateless-backend` branch. Phases 6 to 8 are planned, and their names and APIs are proposed.

- [Phase 1: Durable client acks](01-phase-1-durable-acks.md) ✅: retries after a restart no longer apply a mutation twice on SQL storage.
- [Phase 2: Data-less pokes](02-phase-2-dataless-pokes.md) ✅: pokes stop depending on revisions that one process numbers.
- [Phase 3: Split backend and sync engine](03-phase-3-split.md) ✅: running mutators and holding connections become two classes with a small interface.
- [Phase 4: Stateless backend](04-phase-4-stateless-backend.md) ✅: many backend instances can share one Postgres or MySQL database.
- [Phase 5: Backend API cleanup](05-phase-5-backend-cleanup.md) ✅: removes `subscribe`, names the storage interface so the backend and engine can both use it, and defines `transaction` as the guarantee that storage isolates concurrent writers.
- [Phase 6: Authentication](06-phase-6-auth.md): one `authenticate` function for any auth provider, client IDs bound to users, read rules on pull, and tickets for the hosted engine.
- [Phase 7: Backend handlers](07-phase-7-backend-handlers.md): one request handler for any fetch-based framework, an adapter for Node, and a matching client remote.
- [Phase 8: Hosted sync engine](08-phase-8-hosted-engine.md): the engine runs as its own service, so serverless apps get live updates.

Reference pages: [Deferred work](09-deferred.md) lists everything planned but not needed to ship, each with the trigger that would justify it. [Tandem's tables](10-tandems-tables.md) covers how apps install Tandem's tables. [Tandem's metadata](11-tandem-metadata.md) lists the state Tandem keeps besides app records.

```ts [After Phase 8 (proposed)]
// Serverless backend: a route handler in your app
const backend = new TandemBackend({
	schema, relations, mutators,
	storage: new TandemPostgresStorage({ schema, database: pool }),
	engine: remoteTandemSyncEngine({ url: SYNC_ENGINE_URL, secret }),
})
export const POST = createTandemHandler({ backend, context: authenticate })

// The engine, as its own long-lived service
serve(toNodeHandler(createTandemSyncEngineHandler({ relations, secret })))

// Or, on a long-lived backend, both in one process as today
const server = new TandemServer({ schema, relations, storage, mutators })
```

## Scope

The serverless shape targets stateless backend instances over one shared Postgres or MySQL database with interactive transactions. SQLite, libSQL, D1, and the JSON file keep working with one process. [Actor per room](09-deferred.md#actor-per-room) and [D1 behind stateless Workers](09-deferred.md#d1-behind-stateless-workers) are deferred, because each needs its own design and neither blocks this one.
