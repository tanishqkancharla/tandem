# Phase 2: Data-less pokes ✅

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

## Result

Committed locally in `b83ce8f`, not pushed. A poke is now an empty call, and the SSE stream sends `event: poke` with no data. The commit removes 3,310 lines and adds 279 across 50 files. `instanceId` stays as the client ID that server-run named mutations pass to their hooks; [Phase 4](04-phase-4-stateless-backend.md) replaces it.

One scenario ran against both builds: a viewer behind a JSON transport whose pulls take 15 ms, while the server commits 300 text chunks 4 ms apart.

| Check | Before (`acc9597`) | After (`b83ce8f`) |
| --- | --- | --- |
| SSE frame after an append | `data: {"revision":…,"append":[{"text":"Hello",…}]}` | `data:` (empty) |
| Pokes with a payload | 33 | 0 |
| Pulls during the stream | 3 | 99 |
| Text updates the viewer showed | 3 | 99 |
| Text only grew; viewer reached the final text | yes; yes | yes; yes |
| Core test with the pull queue's merge removed | n/a | Fails: 3 pulls instead of 2 |
| DST, 100 seeds, 5 clients, 20% faults, 3% crashes | 87 ok, 13 ordinary-checkpoint mismatches | 92 ok, 8 ordinary-checkpoint mismatches |
| Same DST at the repaired checkpoint | 100 of 100 pass | 100 of 100 pass |

Pulls rise as planned: about one per pull round trip while text streams. Ordinary-checkpoint mismatches come from lost pokes, which the fallback pull repairs; no new violation kind appeared. All package tests pass, including MySQL and Postgres, the Cloudflare and agent-chat e2e tests, and the todo browser tests.

## Commit summary

`b83ce8f` Make pokes data-less

1. **Client.** `ClientApi.poke` takes no argument and queues a pull ([[b83ce8f:packages/core/src/sync/SyncEngine.ts#L208-L214]]). `PokePayload`, `PokeApi`, `Revision`, `AppendableField`, `deferPull`, `livePullDelay`, `livePullMaxDelay`, and the live layer in `Database` (`applyPoke`, live records, restore rebuild) are gone.
2. **Server.** `emitPokes` pokes the pusher and every client whose dependencies hold a changed collection, or that has not pulled yet ([[b83ce8f:packages/server/src/TandemServer.ts#L868-L891]]). `LivePayloadBuffer`, `lastWrites`, `commitCount`, `livePokeInterval`, and the before-image reads in commit are gone. A storage notification pokes every client.
3. **SSE.** `createTandemEventStreamResponse` and `connectTandemEventSource` take no `schema`; a slow reader keeps one pending poke ([[b83ce8f:packages/server/src/TandemEventStream.ts#L42-L60]]).
4. **Tests.** `Append.spec.ts` and `LivePokeBatching.spec.ts` are deleted. [[b83ce8f:packages/core/test/sync/live.spec.ts]] now checks that commits reach the client through pulls and that pokes during a pull share one follow-up pull. The agent-chat e2e checks that viewers see text in steps with fewer pulls than tokens.
5. **DST.** The server timer, `serverTick`, and payload coverage are gone; pokes are one coverage count. The CLI test uses seeds 21 and 23.
6. **Docs and rules.** The README, twelve docs pages, and rules R0003, R0004, and R0006 drop payloads, live records, revisions, and the `schema` argument.
7. **Dead code.** `ScanWindowDependencies` keeps only `collections`; its membership fields served only live appends. `ClientApi` loses its unused schema parameter.

```changes
b83ce8f
packages/core/src/sync/SyncEngine.ts
packages/core/src/Database.ts
packages/core/src/sync/TandemEventSource.ts
packages/server/src/TandemServer.ts
packages/server/src/TandemEventStream.ts
packages/core/test/sync/live.spec.ts
packages/server/test/LivePokes.spec.ts
packages/server/test/TandemEventStream.spec.ts
packages/server/test/LiveEventStream.spec.ts
examples/agent-chat/apps/server/test/AgentChat.e2e.spec.ts
dst/DstWorld.ts
dst/DstSimulation.ts
docs/sync.md
docs/server.md
tools/semvariant/rules/R0003.md
```
