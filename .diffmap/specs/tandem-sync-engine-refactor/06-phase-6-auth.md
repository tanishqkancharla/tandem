# Phase 6: Authentication

## Problem

Tandem has no users or roles, and apps bring their own auth: cookie sessions, Better Auth, Clerk, Auth0, Supabase, or something custom. Today each app wires auth by hand into its sync endpoint ([[docs/permissions.md]]). That works only because the engine runs in the app's process, so the same endpoint can check the event stream.

After the split, a serverless app's clients connect to a hosted engine on another origin, which never sees the app's session. Three gaps exist even today:

1. **Nothing binds a client ID to a user.** Acknowledgements, views, and engine connections are keyed by `clientId`, and the docs ask every app to write its own `ownsClientId` check ([[docs/permissions.md#L23]]). A caller who learns another client's ID can push, pull, or receive pokes as that client.
2. **Pull has no request context**, so read rules are ad hoc: the app rewrites the window itself before calling `pull`.
3. **The engine pokes a client with no window on every commit** ([[packages/sync/src/TandemSyncEngine.ts#L109-L114]]), so an unauthorized connection sees every commit's timing.

## How others do it

Three patterns recur across sync and realtime products:

| Pattern | Who | Fits | Cost |
| --- | --- | --- | --- |
| **App endpoint checks every request** | Replicache (push and pull are app endpoints), Zero (zero-cache forwards cookies or a bearer token to the app's query and mutate endpoints), Electric (app proxy), Hocuspocus and PartyKit (`onAuthenticate` hooks), Jazz's `authenticate(request)` | Any auth, including cookie and database sessions | Every app writes the check; a hosted service must call back or be proxied |
| **App mints a service token** | Liveblocks (`authEndpoint`), PowerSync custom auth, InstantDB and Firebase custom tokens, Electric's gatekeeper | Any auth: the app's backend vouches for the user | Revocation waits for the token to expire unless the service is told |
| **Service verifies the provider's JWT** | Convex, Triplit, Supabase Realtime, PowerSync, Jazz cloud, Zero (optional) | Clerk, Auth0, Supabase Auth, Firebase | Only JWT apps; `iss`, `aud`, `kid`, and JWKS setup are the most common complaints |

Lessons that apply directly:

- **Bind client identity on the server.** Replicache's launch checklist and Zero's 1.11.5 security advisories both come from client IDs that were not tied to a verified user. Zero added `ZERO_AUTH_REQUIRE_SERVER_USER_ID` for this, and it is off by default.
- **Read rules are filters, not errors.** Zero returns an always-false filter rather than throwing; InstantDB filters results. Firebase's "rules are not filters" is a long-running source of confusion.
- **Bound how long a connection outlives its auth.** Zero revalidates open connections every 300 seconds by default; Jazz requires an `expiresAt`. Hocuspocus has an open issue because revoked users keep editing until they reconnect.
- **Browsers cannot send headers on `EventSource` or cross-origin WebSockets**, so a hosted engine gets a cookie on a shared domain or a short-lived token in the URL (Cloudflare's guidance, PartyKit's examples).

Tandem's hosted engine only sends data-less pokes, while the app's backend owns push and pull. That is Replicache's split, so the app's backend should stay the only place that understands the app's auth.

## Proposal

The app writes one function. Tandem does the rest.

```ts [The one function the app writes (proposed)]
type TandemSession<Context> = {
	/** Who is syncing: a user, or a user in a workspace. Opaque to Tandem. */
	subject: string
	/** Passed to mutator authorize hooks and to authorizeWindow. */
	context: Context
}

// Read the app's own cookie, bearer token, or JWT; return a session or a Response to refuse.
type Authenticate<Context> = (request: Request) => Promise<TandemSession<Context> | Response>
```

Because `authenticate` receives the raw `Request`, it works with any auth library. Helpers such as `fromJwt({ jwksUrl, audience })` can come later; they would only produce an `authenticate`.

```mermaid [Who checks what]
flowchart LR
    C[Client] -->|push, pull: app credential| B[Backend: authenticate]
    B -->|pull response: connect ticket| C
    C -->|connect: ticket in URL| E[Engine: verifies ticket offline]
    B -->|setWindow, commit, disconnect: shared secret| E
```

**1. Push and pull.** The handler from [Phase 7](07-phase-7-backend-handlers.md) runs `authenticate` on every request. Tandem stores `subject` next to the client's acknowledgement in `tandem_clients`, on the client's first request, so a later request for that `clientId` with another subject gets `403`. The `ownsClientId` helper apps write today goes away.

**2. Read rules.** Pull takes the session's context, and one optional hook narrows the window before the read and before `setWindow`, so the engine only learns what the user may read:

```ts [Backend (proposed)]
new TandemBackend({
	schema, relations, storage, mutators, hooks,
	authorizeWindow: (window, context) => window.map((query) => ({
		...query, where: { ...query.where, workspaceId: context.workspaceId },
	})), // or return an Error to refuse the pull with 403
})
```

**3. Connecting to a hosted engine.** Each pull response carries a ticket: `{ clientId, subject, exp }` signed with a key the backend and engine share, valid for 60 seconds. The client opens `ENGINE_URL/events?ticket=…`; the engine checks the signature and expiry without calling anyone. The URL is fetched again for each reconnect, and a stream connects only after a pull, which `ready` already does. With `TandemServer`, the stream is same-origin, so the handler runs `authenticate` on it directly and no ticket is needed.

**4. Backend to engine.** The same key, sent on every `setWindow`, `commit`, and `disconnect`.

**5. Revocation.** `backend.revoke({ subject })` calls `engine.disconnect({ subject })`, which closes that user's streams at once. As a backstop, the engine closes every stream after 5 minutes, like Zero's revalidation; the client reconnects through a pull, which runs `authenticate` again. A revoked user is out within 5 minutes even if `disconnect` is lost.

**6. Client.** The remote takes an optional `headers()` function for bearer-token apps; cookie apps pass nothing. A `401` calls `headers()` once more, then the client reports `needs-auth` and stops retrying. Downloaded data stays until the app closes the client, as today.

```ts [Wiring (proposed)]
// App backend (Next.js route, serverless)
export const { GET, POST } = createTandemHandler({ backend, authenticate, engine: { url: ENGINE_URL, key } })

// Engine service
serve(toNodeHandler(createTandemSyncEngineHandler({ relations, key, allowedOrigins: [APP_ORIGIN] })))

// Client
tandemHttpRemote({ url: "/api/tandem", engineUrl: ENGINE_URL, headers: async () => ({ authorization: `Bearer ${await getToken()}` }) })
```

The engine also stops poking a connection that has no window yet. A ticketed connection always follows a pull, and a `TandemServer` client pulls on `ready`, so no client loses a poke it needs.

## Rejected alternatives

- **The engine verifies the app's credential (JWT or forwarded cookie).** It saves the ticket but works only for JWT apps, or needs a callback to the app on every connect, and puts app auth config in a second service. Worth adding later as a convenience for JWT providers, beside tickets.
- **Proxy the event stream through the app's backend.** Every client edge would hit the app's own endpoint and nothing would be in a URL. Serverless functions cannot hold a stream, which is the reason the engine is hosted; this is only what `TandemServer` already does.

## Open risks

- **The ticket is in the URL**, so it reaches engine and proxy logs. It lives 60 seconds, names one client, and only opens a stream of data-less pokes. Making tickets single-use or adding a fetch-based stream that sends headers can come later if needed.
- **A shared key lets anyone who holds it mint tickets.** That is fine when the app runs its own engine. A hosted cloud engine should verify with a public key instead, so the cloud cannot mint tickets ([deferred](09-deferred.md#engine-protocol-and-hosted-cloud)).
- **`subject` in `tandem_clients`** is a new column, so this phase adds a migration ([Tandem's tables](10-tandems-tables.md)).

## Phase goals

1. **Any auth works with one function.** The examples authenticate with a cookie session and with a bearer JWT using the same `authenticate` signature, and neither writes client-ID checks.
2. **Unauthenticated sync fails clearly.** Push and pull without a session return `401`, and a connect without a valid ticket is refused. The client reports `needs-auth` instead of retrying forever.
3. **A stolen client ID is useless.** A second user pushing, pulling, or connecting with someone else's `clientId` gets `403` and no pokes.
4. **Reads follow the app's rules.** A user who may read only their own workspace never receives another workspace's record, through a pull or a poke-triggered pull, and the engine never holds a window wider than `authorizeWindow` allowed.
5. **Revoked access stops pokes.** After `backend.revoke`, the user's streams close, and if that call is lost they close within 5 minutes and cannot reconnect.
6. **Verification.** Browser tests cover each goal against `TandemServer` and against a hosted engine on another origin. `dst/` adds a client that reuses another client's ID and checks that it is refused.
