# @tanishqkancharla/tandem-sync

Part of [Tandem](https://github.com/tanishqkancharla/tandem). `TandemSyncEngine` holds client connections and pokes clients after commits that may change what they read. It needs no storage: a backend tells it each pull's window and the collections each commit wrote. Most apps install [`@tanishqkancharla/tandem-server`](../server), which runs a backend and a sync engine in one process and re-exports this package.

> [!WARNING]
> Tandem is pre-1.0. APIs change without notice.

```ts
const engine = new TandemSyncEngine({
	relations,
	// Lets the backend free its per-client pull memory.
	onDisconnect: (clientId) => backend.forget(clientId),
})
// GET /api/tandem/events -> createTandemEventStreamResponse({ engine, clientId, signal })
```

See the [server documentation](https://docs.tandemsync.dev/server).
