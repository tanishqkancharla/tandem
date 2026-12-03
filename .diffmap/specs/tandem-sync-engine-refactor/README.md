# Split Tandem sync engine

A plan to run Tandem's server on serverless hosts such as Vercel, Netlify, and Lambda, by splitting [[packages/server/src/TandemServer.ts#TandemServer]] into a stateless `TandemBackend` and a long-lived `TandemSyncEngine`. Phases 1 to 3 are shipped; Phase 4 is built and committed locally, not pushed. Phases 4 and 5 are not built, and their names and APIs are proposed.

## Problem

Every request for a data scope must reach one long-lived process ([[docs/existing-api-server.md]]), because `TandemServer` keeps acknowledgements, revisions, client views, connections, and a run queue in memory. Serverless hosts run each request on any free instance and keep nothing between requests, so Tandem cannot run there today.

```mermaid diff [One process becomes a stateless backend and a long-lived engine]
flowchart LR
-   C[Client] -->|push, pull, events| S[TandemServer: one process per scope]
-   S --> DB[(Database)]
+   C[Client] -->|push, pull| B[TandemBackend: any instance]
+   B --> DB[(Database)]
+   B -->|windows, collections| E[TandemSyncEngine: one per scope]
+   E -->|poke| C
```

## Plan

Each phase solves one problem that blocks the next. Only these five are needed to reach the goal.

- [Phase 1: Durable client acks](01-phase-1-durable-acks.md) ✅: A retry after a restart applies a mutation twice on SQL storage, and on a stateless backend every request is a restart.
- [Phase 2: Data-less pokes](02-phase-2-dataless-pokes.md) ✅: Poke payloads depend on revisions numbered by one process, which a stateless backend cannot provide.
- [Phase 3: Split backend and sync engine](03-phase-3-split.md) ✅: Running mutators and holding connections share memory in one class, so they cannot run in different processes.
- [Phase 4: Stateless backend](04-phase-4-stateless-backend.md) ✅: Two instances serving one scope lose updates and can return torn pulls.
- [Phase 5: Remote sync engine](05-phase-5-remote-engine.md): A serverless function cannot hold event streams, so other users' changes wait for the 60-second fallback pull.

[Tandem's tables](07-tandems-tables.md) ✅ covers how apps install and upgrade the tables these phases add. [Tandem's metadata](08-tandem-metadata.md) lists the state Tandem stores besides app records, and how pushes and pulls use it. [Deferred work](06-deferred.md) lists changes that help in some cases, such as Durable Object hibernation, each with the trigger that would justify building it, and the open question of what commits tell the engine.

```ts [After Phase 5 (proposed)]
// Backend, in a serverless function
const backend = new TandemBackend({
	schema, relations, storage, mutators,
	engine: remoteTandemSyncEngine({ url: `${SYNC_URL}/scopes/${scope}`, secret }),
})

// One process per scope still works, as today
const server = new TandemServer({ schema, relations, storage, mutators })
```

## Scope: one shared database

This plan targets one deployment shape: stateless backend instances over one shared Postgres or MySQL database, which every instance can reach and which runs interactive transactions. SQLite and libSQL keep working with one process, as today.

Two other shapes are [deferred](06-deferred.md), because each needs its own design and neither blocks this one:

| Shape | Example | Why it is deferred |
| --- | --- | --- |
| [Actor per room](06-deferred.md#actor-per-room) | Each Durable Object or Rivet actor owns one room's SQLite | The data is split across many small databases. That raises its own questions, such as how one client syncs several rooms, and Phase 4's concurrency work does not apply to it |
| [D1 behind stateless Workers](06-deferred.md#d1-behind-stateless-workers) | Workers share one D1 database | D1 has no interactive transactions, so Phase 4's snapshot isolation cannot run on it. It needs a single-writer object for pushes |

Also out of scope: Ably or Pusher, and database change feeds.
