# Phase 6: Authentication

## Problem

Tandem has no users or roles. The app authenticates every sync request and decides what each caller may read and write ([[docs/permissions.md]]). Today that works through one app endpoint: the engine runs in the same process, so the endpoint that checks push and pull also checks the event stream before calling `createTandemEventStreamResponse` ([[packages/sync/src/TandemEventStream.ts#createTandemEventStreamResponse]]).

The split breaks that. On a serverless backend the client's connection goes to a hosted engine on another origin, which never sees the app's session. This must be decided before the split ships, because it shapes the handler API in [Phase 7](07-phase-7-backend-handlers.md) and the engine in [Phase 8](08-phase-8-hosted-engine.md). This page lays out the options; nothing is decided yet.

```mermaid [Four places that need a credential]
flowchart LR
    C[TandemClient] -->|1. connect| E[TandemSyncEngine]
    C -->|2. push, pull| B[TandemBackend in your handler]
    B -->|3. setWindow, commit, disconnect| E
    B --> DB[(Your database)]
```

| Edge | Today | Gap after the split |
| --- | --- | --- |
| 1. Client connects to the engine | The app's endpoint checks the session, then opens the stream | A hosted engine cannot read the app's session. `EventSource` cannot send headers, so a credential travels in the URL or in a cookie |
| 2. Push and pull | The app checks the session. Push passes `context` to mutator hooks; pull takes none, so the app rewrites the window itself before `pull` | Read rules stay ad hoc, and every framework handler would repeat them |
| 3. Backend calls the engine | In-process calls | Calls cross the network and need their own credential |
| 4. Revoking access | The app aborts the stream's signal | The backend cannot reach a stream held by another service |

## 1. Connecting to a hosted engine

| Option | How it works | Cost |
| --- | --- | --- |
| **A. Backend-signed token** | Each pull returns a short-lived token, `{ clientId, exp }`, signed with a secret the backend and engine share (HMAC through Web Crypto). The client puts it in the event stream URL; the engine verifies it with no network call | The engine knows nothing about app auth. Revocation waits for the token to expire unless the backend also calls `disconnect` |
| **B. Engine forwards credentials** | The engine passes the client's cookies or `Authorization` header to an app endpoint and connects only if the endpoint approves. Zero does this: zero-cache forwards cookies or a bearer token to the app's query and mutate endpoints ([Zero auth](https://zero.rocicorp.dev/docs/auth)) | One auth code path, but one HTTP call per connect and reconnect. Cookies only reach an engine on a subdomain of the app, with cookies set on the root domain |
| **C. Engine verifies the app's JWT** | The engine checks the app's own JWT against a shared secret or a JWKS URL, then reads the client binding from a claim | No call per connect, but only for apps with JWT sessions, and the app must put the client ID or user in the token |

For `TandemServer`, the engine runs in the app's process, so the app's endpoint keeps checking the stream as it does today, whichever option is picked.

```ts [Option A, from the developer's side (proposed)]
// Backend: the handler signs a connect token into each pull response
createTandemHandler({ backend, context: authenticate, engineSecret })

// Client: the remote reads the token from the pull and opens the stream with it
new TandemClient({ remote: tandemHttpRemote({ url: "/api/tandem", engineUrl: SYNC_ENGINE_URL }) })
```

## 2. Read access on pull

| Option | How it works |
| --- | --- |
| **a. App rewrites the window (today)** | The app checks and narrows the scan window before calling `pull`, including every relation include ([[docs/permissions.md#L50]]) |
| **b. Pull context and a window hook** | `pull(args, { context })` mirrors push. A backend hook, `authorizeWindow(window, context)`, returns the allowed window or an `Error`, and runs before the read, the same way `authorize` hooks run before named mutations |

## 3. Backend-to-engine calls

A secret the backend and engine share, sent on every call. The engine rejects calls without it. Option A can reuse the same secret.

## 4. Revoking access

The engine gains `disconnect(clientId)`, which closes that client's streams. The backend calls it when the app reports that access ended. With option A, a revoked client cannot reconnect after its token expires, because its next pull fails authentication.

## Suggested starting point

Not decided. A, b, a shared secret, and `disconnect` cover every deployment without making the engine understand the app's sessions. A also matches how the backend already learns the client's identity on each pull. B is the fallback if per-pull tokens turn out awkward for long-lived tabs.

Questions to answer before building:

1. Does the token bind only `clientId`, or also a user ID the engine checks again on reconnect?
2. How long does a token live, and does the client refresh it with a pull before reconnecting?
3. Does `authorizeWindow` narrow windows silently or reject them? Zero narrows: a query a user may not read returns no rows.
4. Are anonymous clients allowed to connect?

## Phase goals

1. **Unauthenticated sync fails clearly.** Without a session, push and pull return `401`, and a connect without a valid credential is refused. The client reports that it needs authentication instead of retrying forever.
2. **Reads follow the app's rules.** A user who may read only their own tasks never receives another user's task, through a pull or through a poke-triggered pull.
3. **Revoked access stops pokes.** After the app revokes a user, their stream closes and later connects fail.
4. **Verification.** A browser test covers each goal against `TandemServer` and against a hosted engine, with the backend and engine on different origins.
