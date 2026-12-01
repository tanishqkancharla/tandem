# @tanishqkancharla/tandem-backend

Part of [Tandem](https://github.com/tanishqkancharla/tandem). `TandemBackend` runs named mutators, pushes, pulls, and queries against a storage adapter, and holds no client connections. Most apps install [`@tanishqkancharla/tandem-server`](../server), which runs a backend and a sync engine in one process and re-exports this package.

> [!WARNING]
> Tandem is pre-1.0. APIs change without notice.

```ts
const engine = new TandemSyncEngine({
	relations: {},
	// Frees the backend's per-client pull memory with the last connection.
	onDisconnect: (clientId) => backend.forget(clientId),
})
const backend = new TandemBackend({ schema, relations: {}, storage, engine })
// POST /api/tandem -> handleTandemRequest(backend, request)
```

The `./sql` entry holds the SQL storage adapters. See the [server documentation](https://docs.tandemsync.dev/server).
