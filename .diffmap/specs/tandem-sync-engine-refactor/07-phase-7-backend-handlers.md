# Phase 7: Backend handlers

## Problem

Adding Tandem to a backend today means writing the transport by hand on both sides. The todo example routes `POST /api/tandem` to `handleTandemRequest` and builds its own event stream route, reading `clientId` from the query string ([[examples/todo/apps/server/src/app.ts#L66-L86]]). On the client it writes a 111-line `RemoteApi` that posts the same envelope and opens the stream ([[examples/todo/apps/web/src/TodoHttpRemote.ts#TodoHttpRemote]]). The Cloudflare example repeats both ([[examples/cloudflare/apps/server/src/index.ts]], [[examples/cloudflare/apps/server/src/remote.ts]]).

`handleTandemRequest` covers push and pull on fetch-based runtimes only ([[packages/backend/src/handleTandemRequest.ts#handleTandemRequest]]). The north star is a great developer experience on any backend framework: a few lines in the app's existing router, with auth from [Phase 6](06-phase-6-auth.md), and nothing Tandem-specific left to write on the client.

## Change

One fetch handler is the core: `(request: Request) => Promise<Response>`. Most current frameworks accept that shape directly, and a small adapter covers Node's `http` and Express. The client gets a remote that speaks the same protocol.

```mermaid diff [Who writes the transport]
flowchart LR
-   R[App-written RemoteApi] -->|"{ action, args }"| H[App-written routes]
-   H --> HT[handleTandemRequest]
-   H --> ES[createTandemEventStreamResponse]
+   R2[tandemHttpRemote] --> H2[createTandemHandler]
+   H2 -->|push, pull| B[TandemBackend]
+   H2 -->|events, with TandemServer| E[TandemSyncEngine]
```

```ts [The handler (proposed)]
createTandemHandler({
	backend, // or server, a TandemServer, which also serves the event stream
	/** Runs first on every request. Return the request context, or a Response to refuse it. */
	context: (request: Request) => Promise<RequestContext | Response>,
}): (request: Request) => Promise<Response>
// POST {base}         push and pull, as handleTandemRequest does today
// GET  {base}/events  the event stream, only when the handler has an engine
```

With a `TandemBackend` and a hosted engine, the handler serves push and pull, and the client connects to the engine for events ([Phase 8](08-phase-8-hosted-engine.md)). With a `TandemServer`, it serves both. `handleTandemRequest` is replaced by this handler.

## Phase goals

Each goal is the code a developer writes. `authenticate` is the app's own session check.

1. **Hono, Cloudflare Workers, Bun, and Deno** mount the fetch handler as is:

   ```ts
   const tandem = createTandemHandler({ server, context: authenticate })
   app.all("/api/tandem/*", (c) => tandem(c.req.raw)) // Hono
   export default { fetch: tandem } // Workers, Bun
   ```

2. **Next.js App Router, TanStack Start, and Remix** export it as route handlers:

   ```ts
   // app/api/tandem/[[...path]]/route.ts
   const tandem = createTandemHandler({ backend, context: authenticate })
   export { tandem as GET, tandem as POST }
   ```

3. **Node `http` and Express** wrap it once:

   ```ts
   app.all("/api/tandem/*", toNodeHandler(tandem))
   ```

4. **The client needs no transport code.** The client takes a remote built from the same base URL, and the React provider is unchanged:

   ```tsx
   const client = new TandemClient({ schema, relations, remote: tandemHttpRemote({ url: "/api/tandem" }) })
   <TandemClientProvider client={client} connect>
   ```

5. **Failures are ordinary HTTP.** A `Response` from `context`, such as `401`, goes back unchanged, and the client reports it ([Phase 6](06-phase-6-auth.md)). A malformed body returns `400` without touching storage.
6. **Verification.** The todo and Cloudflare examples drop their hand-written routes and remotes. A Next.js example and a Node `http` example run the shared browser scenarios for sync and persistence.
