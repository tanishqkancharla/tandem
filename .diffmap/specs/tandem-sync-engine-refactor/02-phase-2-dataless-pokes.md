# Phase 2: Data-less pokes

## Problem

A poke can carry text appended to a record, so streamed agent text shows before the client pulls ([[packages/core/src/sync/SyncEngine.ts#PokePayload]]). To apply an append safely, the client must know which server commit it follows, so each commit gets a revision: a server instance ID and a counter ([[packages/core/src/sync/SyncEngine.ts#Revision]]). The server also keeps the last write of 10,000 records, per-client invalidation sets, and a [[packages/server/src/LivePayloadBuffer.ts#LivePayloadBuffer]] in [[packages/server/src/TandemServer.ts#TandemServer]] memory.

All of this assumes one process numbers every commit. With a stateless backend ([Phase 4](04-phase-4-stateless-backend.md)), each request may run on another instance, so revisions from two instances cannot be compared, and no instance knows the last writes. Keeping payloads would mean a per-scope commit counter in the database, written on every commit, and a record of last writes in the remote engine ([Phase 5](05-phase-5-remote-engine.md)). Deleting them is less work than moving them.

The cost: streamed text updates once per pull, about every 100–300 ms while text streams, instead of once per chunk, and each pull resends the whole record. You already chose this trade.

## Change

Remove poke payloads, live appends, and revisions. A poke only means "pull now".

```services diff [Streamed agent chunk before vs. after]
 service Server "TandemServer" [[packages/server/src/TandemServer.ts#TandemServer]]
-  state lastWrites = 10k record revisions
-  state liveBuffer = buffered appends (50 ms)
 service Viewer "Viewer client" [[packages/core/src/sync/SyncEngine.ts#SyncEngine]]
   state message = "Hello"
-  state deferredPull = quiet timer (200 ms)

 start "Server commits a streamed text chunk"
   > Without poke payloads, every update arrives through pull, removing all revision and live-buffer state.

 step "Server commits appended text and emits a poke"
   Server -> Server: commit("Hello world")
-  Server -> Viewer: poke({ revision, append: [{ field: "text", offset: 5, text: " world" }] })
-  Viewer.message = "Hello world" (shown immediately)
-  Viewer.deferredPull = wait for quiet (200–1000 ms)
+  Server -> Viewer: poke()
+    > Empty frame; no schema codec needed on the SSE stream.

 step "Viewer pulls the committed record"
   Viewer -> Server: pull(cookie, scanWindow)
-  Server -> Viewer: patch, revision
+  Server -> Viewer: patch (whole message record)
   Viewer.message = "Hello world"
```

## Protocol and server simplification

```diff [Core sync types]
 export type ClientApi<Schema extends AnySchema = AnySchema> = {
 	clientId: ClientId
-	poke: (payload?: PokePayload<Schema>) => Promise<void>
+	poke: () => Promise<void>
 }

 export type PullResponse<Schema extends AnySchema> = {
 	cookie: Cookie
 	patch: Patch<Schema>
 	lastMutationId: MutationId
-	revision?: Revision
 }
```

```callstack [TandemServer.emitLivePokes]
 TandemServer.emitLivePokes(changes) [[packages/server/src/TandemServer.ts#TandemServer.emitLivePokes]]
 └── for each connected client:
     ├── if no collection it reads changed and it did not push: skip
-    ├── appends = liveAppends(client, changes)
-    ├── if appends: buffer in LivePayloadBuffer, throttle per livePokeInterval
-    └── else: mark collections invalidated, pokeNow(client)
+    └── poke(client) # bare poke, no payload
```

## Phase goals

1. **Lean core and server surface.** Remove `PokePayload`, `PokeAppendOp`, `PokeApi`, `Revision`, `AppendableField`, `Database.applyPoke` ([[packages/core/src/Database.ts#Database]]), `SyncEngine.deferPull` / `livePullDelay` / `livePullMaxDelay` ([[packages/core/src/sync/SyncEngine.ts#SyncEngine]]), tab payload forwarding ([[packages/core/src/tabs/TabHub.ts]]), [[packages/server/src/LivePayloadBuffer.ts#LivePayloadBuffer]], and `deriveAppends` / `lastWrites` / `commitCount` / `instanceId` in `TandemServer`.
2. **Schema-free event stream and event source.** Calling [[packages/server/src/TandemEventStream.ts#createTandemEventStreamResponse]] and [[packages/core/src/sync/TandemEventSource.ts#connectTandemEventSource]] no longer requires a `schema` argument:

```ts [Schema-free SSE wiring (proposed)]
// Server
createTandemEventStreamResponse({ remote: server, clientId, signal })

// Client
connectTandemEventSource({ url: `/api/tandem/events?clientId=${clientId}`, poke })
```

3. **Streamed text still streams smoothly.** Pokes arriving during an in-flight pull coalesce into one follow-up pull via `TaskQueue`, so viewers receive updates once per pull round trip (~100–300 ms).
4. **Verification.** Remove live-payload-only tests ([[packages/server/test/Append.spec.ts]], [[packages/server/test/LivePokeBatching.spec.ts]]), simplify [[packages/core/test/sync/live.spec.ts]] to bare-poke behavior, update [[examples/agent-chat/apps/server/test/AgentChat.e2e.spec.ts]] to assert incremental pulls see intermediate text, and update `dst/` to drop live-append checks while keeping named-mutator append coverage.
