# Stack integration tests and incremental adoption

## Problem overview

Tandem needs evidence that a developer can add it to one feature in an existing app while keeping their database, authentication, API routes, and background writers. The current React/Vite/Hono todo app proves browser sync over HTTP with JSON-file storage. It does not yet prove adoption over existing Postgres tables or integration with a second framework.

Detailed correctness coverage already belongs to the packages: [[packages/core/test/sync/basic.spec.ts]] covers client sync, [[packages/server/test/TandemServer.spec.ts]] covers the server boundary, [[packages/react/test/TandemClientProvider.spec.tsx]] covers React, and [[dst/dst.spec.ts]] exercises generated faults. Browser integrations should reuse a few representative workflows without copying these suites.

A user action in the existing example follows this path:

```callstack
 App [[examples/todo/apps/web/src/App.tsx#App]]
 └── TodoHttpRemote.push [[examples/todo/apps/web/src/TodoHttpRemote.ts#TodoHttpRemote.push]]
     └── createTodoApp # handle the HTTP request [[examples/todo/apps/server/src/app.ts#createTodoApp]]
         └── TandemServer.push [[packages/server/src/TandemServer.ts#TandemServer.push]]
             └── commit application records and mutation acknowledgments [[packages/server/src/TandemServer.ts#TandemServer.applyPush]]
```

Existing-table integration needs more than storing tuples in Postgres. [[packages/server/src/storage/TandemServerStorage.ts#TandemServerStorageApi]] exposes tuple scans and commits; [[packages/core/src/query/executeQuery.ts#executeScanWindowAsync]] loads involved collections before evaluating query operations in JavaScript. Efficient mapped SQL queries need a deliberate boundary.

Mutation acknowledgments already reach storage. Revisions, client result tracking, and operation serialization still belong to one server process, and ordinary database writes do not emit its pokes. The durability description in [[docs/server.md]] needs to be corrected as that integration lands.

## Solution overview

Keep runnable consumers in `examples/` and share browser scenarios in `e2e/`. Each real app owns its environment construction. Scenarios interact with visible controls, while fixtures manage storage, ports, browser sessions, startup, and shutdown.

Phase 1 is implemented locally and remains uncommitted. The shared harness imports the existing example fixture directly; there is no forwarding fixture under `e2e/stacks/vite-hono/`. The Next app and Postgres integration remain planned:

```mermaid
flowchart TD
    S[Run shared browser scenarios] --> V[Start the existing Vite and Hono app]
    S -. planned .-> N[Start a Next.js and Postgres app]
    V --> E[Exercise the todo UI]
    N --> A[Exercise ordinary CRUD and Tandem screens]
    A --> API[Call the ordinary authenticated API]
    A --> T[Push and pull through Tandem]
    API --> DB[Read and write existing application tables]
    T --> B[Use the Postgres integration]
    B --> DB
    DB --> C[Detect changes and recover missed notifications]
    C --> B
    %% ref node:S [[sync:new:4-26]] [[persistence:new:4-32]]
    %% ref node:V [[environment:new:19-59]]
    %% ref node:E [[examples/todo/apps/web/src/App.tsx#App]]
    %% ref node:T [[packages/core/src/sync/SyncEngine.ts#RemoteApi]]
```

The current harness has one named Playwright project, `vite-hono`. Keep that direct setup until a second app demonstrates what needs to vary. A stack-specific fixture should own actual setup or configuration; a module that only re-exports another fixture adds no responsibility.

## Goals

- Run the same user-visible sync workflows against Vite/Hono and Next.js/Postgres.
- Show ordinary CRUD and Tandem screens reading and writing the same existing data.
- Preserve existing API writes, authentication, authorization, and database writers.
- Exercise public package exports and built libraries in real browsers.
- Keep package correctness tests and stack E2Es separately runnable.
- Make each example independently runnable and useful as integration documentation.

## Non-goals

- Running every package or simulation test against every stack combination.
- Building a universal app driver that hides Playwright interactions.
- Supporting every framework, database, or backend language before the first integration works.
- Adding field-level patches, a new conflict model, or a client query-engine rewrite here.
- Claiming serverless support, production scale, crash-durable pending writes, or hosted-provider support from local E2Es alone.

## Implementation

Phase 1 establishes the browser harness. Phase 2 chooses the database boundary before phases 3–5 implement it. Phase 6 builds the second consumer, phase 7 shares its workflows, phase 8 proves incremental adoption, and phase 9 wires production builds and CI. Split a database implementation into smaller commits if needed without changing these dependencies.

### ✅ Phase 1: Promote the existing browser workflows

**Today**

Before this phase, the todo example owned sync, reload-persistence, presentation, and transport tests in one browser suite. Its runner launched development commands with fixed ports and a temporary data file that outlived the run.

**Proposed**

Move sync and persistence into a top-level E2E workspace. Keep input normalization, seed presentation, remaining counts, and HTTP transport checks with the todo example. Give both suites isolated environments and explicit cleanup.

The new runner registers the `vite-hono` project. The three promoted scenarios keep their browser actions and assertions inline; the example retains its own UI tests:

```callstack
-run all todo browser workflows together [[todo-runner:old:15-44]]
-├── exercise sync and persistence beside presentation checks [[todo-ui:old:60-138]]
+run the named shared project [[runner:new:3-9]]
+├── exercise two-client sync [[sync:new:4-26]]
+├── exercise completion and deletion after reload [[persistence:new:4-32]]
+└── open independent browser sessions [[sessions:new:5-20]]
 keep todo presentation checks beside the example [[todo-ui:new:14-48]]
```

The browser fixture now imports the example's environment fixture directly. That fixture creates a new data directory and Vite cache for each test, starts the real API and web servers, and yields their URL. Development startup uses the same API constructor and Vite configuration:

```callstack
 open the test environment [[environment:new:19-59]]
+├── startTodoServer # start the API on an OS-assigned port [[api-host:new:70-77]]
+│   └── openTodoServer # acquire storage and the HTTP listener [[api-host:new:17-57]]
+├── createTodoViteConfig # configure the real app and API proxy [[vite:new:7-31]]
+├── createServer # acquire Vite and its HTTP listener [[environment:new:35-58]]
+└── use # make the listening app available to Playwright [[environment:new:59]]
```

Playwright owns the primary browser context. The shared fixture closes its additional context; disposable stacks release Vite, the API, and temporary data in reverse acquisition order, including when setup or a test fails. Vite's `listen()` substitutes its default for port zero, so the fixture binds Vite's public HTTP server directly to port `0`:

```mermaid
flowchart LR
    A[Create temporary data and cache] --> B[Start the API on port 0]
    B --> C[Start Vite on port 0]
    C --> D[Open browser sessions]
    D --> E[Drive visible controls and assert outcomes]
    E --> F[Close sessions and servers, then remove temporary data]
    %% ref node:A [[environment:new:20-28]]
    %% ref node:B [[environment:new:30-34]] [[api-host:new:22-57]]
    %% ref node:C [[environment:new:35-58]]
    %% ref node:D [[sessions:new:5-20]]
    %% ref node:E [[sync:new:8-26]] [[persistence:new:4-32]]
    %% ref node:F [[sessions:new:12-14]] [[environment:new:20-44]] [[api-host:new:17-42]]
```

`pnpm-workspace.yaml` registers the new private workspace, its dependency graph includes the real example, and generated reports are ignored. Transport checks remain in [[examples/todo/apps/web/e2e/remote.spec.ts]], where the HTTP remote itself is the test subject. No Tandem library behavior changes in this phase.

Both runners pass together with `pnpm exec turbo run test:e2e --filter=@tandem/e2e --filter=@tandem/example-todo-web`: 3 shared workflows and 5 example checks. The existing 140 package tests, type checks, lint, and changed-file formatting checks pass. Development API startup, health, and SIGTERM shutdown were also checked, and fixture runs leave no temporary directories behind.

Run only the shared project with `pnpm exec turbo run test:e2e --filter=@tandem/e2e -- --project vite-hono`. This phase still uses the example's Vite development configuration and source aliases; production app builds and CI remain phase 9. The following patches record the current uncommitted implementation.

```source-diff:runner:e2e/playwright.config.ts
diff --git a/e2e/playwright.config.ts b/e2e/playwright.config.ts
new file mode 100644
index 0000000..8f36f84
--- /dev/null
+++ b/e2e/playwright.config.ts
@@ -0,0 +1,9 @@
+import { defineConfig, devices } from "@playwright/test"
+
+export default defineConfig({
+	testDir: "./scenarios",
+	fullyParallel: false,
+	workers: 1,
+	use: { trace: "retain-on-failure" },
+	projects: [{ name: "vite-hono", use: devices["Desktop Chrome"] }],
+})
```

```source-diff:sessions:e2e/fixtures.ts
diff --git a/e2e/fixtures.ts b/e2e/fixtures.ts
new file mode 100644
index 0000000..88afba1
--- /dev/null
+++ b/e2e/fixtures.ts
@@ -0,0 +1,20 @@
+import type { Page } from "@playwright/test"
+import * as errore from "errore"
+import { test as stackTest } from "../examples/todo/apps/web/e2e/fixtures.js"
+
+export const test = stackTest.extend<{ page1: Page; page2: Page }>({
+	page1: async ({ page }, use) => {
+		await page.goto("/")
+		await page.getByRole("checkbox").first().waitFor()
+		await use(page)
+	},
+	page2: async ({ baseURL, browser }, use) => {
+		await using cleanup = new errore.AsyncDisposableStack()
+		const context = await browser.newContext({ baseURL })
+		cleanup.defer(() => context.close())
+		const page = await context.newPage()
+		await page.goto("/")
+		await page.getByRole("checkbox").first().waitFor()
+		await use(page)
+	},
+})
```

```source-diff:sync:e2e/scenarios/sync.spec.ts
diff --git a/e2e/scenarios/sync.spec.ts b/e2e/scenarios/sync.spec.ts
new file mode 100644
index 0000000..30b6b1f
--- /dev/null
+++ b/e2e/scenarios/sync.spec.ts
@@ -0,0 +1,26 @@
+import { expect } from "@playwright/test"
+import { test } from "../fixtures.js"
+
+test("syncs changes in both directions between browser clients", async ({
+	page1,
+	page2,
+}) => {
+	const todoText = `Shared todo ${crypto.randomUUID()}`
+	await page1.getByLabel("New todo").fill(todoText)
+	await page1.getByRole("button", { name: "Add", exact: true }).click()
+
+	const checkbox = page1.getByRole("checkbox", { name: todoText })
+	const observerCheckbox = page2.getByRole("checkbox", { name: todoText })
+	await expect(checkbox).not.toBeChecked()
+	await expect(observerCheckbox).not.toBeChecked()
+
+	await page2.locator("label").filter({ hasText: todoText }).click()
+	await expect(observerCheckbox).toBeChecked()
+	await expect(checkbox).toBeChecked()
+
+	await page1
+		.getByRole("button", { name: `Delete ${todoText}`, exact: true })
+		.click()
+	await expect(checkbox).toHaveCount(0)
+	await expect(observerCheckbox).toHaveCount(0)
+})
```

```source-diff:persistence:e2e/scenarios/persistence.spec.ts
diff --git a/e2e/scenarios/persistence.spec.ts b/e2e/scenarios/persistence.spec.ts
new file mode 100644
index 0000000..479a58d
--- /dev/null
+++ b/e2e/scenarios/persistence.spec.ts
@@ -0,0 +1,32 @@
+import { expect } from "@playwright/test"
+import { test } from "../fixtures.js"
+
+test("persists completion across reloads", async ({ page1, page2 }) => {
+	const todoText = `Completion todo ${crypto.randomUUID()}`
+	await page1.getByLabel("New todo").fill(todoText)
+	await page1.getByRole("button", { name: "Add", exact: true }).click()
+	await expect(
+		page1.getByRole("checkbox", { name: todoText }),
+	).not.toBeChecked()
+
+	await page1.locator("label").filter({ hasText: todoText }).click()
+	await expect(page2.getByRole("checkbox", { name: todoText })).toBeChecked()
+	await page1.reload()
+	await expect(page1.getByRole("checkbox", { name: todoText })).toBeChecked()
+})
+
+test("persists deletion across reloads", async ({ page1, page2 }) => {
+	const todoText = `Deleted todo ${crypto.randomUUID()}`
+	await page1.getByLabel("New todo").fill(todoText)
+	await page1.getByRole("button", { name: "Add", exact: true }).click()
+	await expect(page2.getByRole("checkbox", { name: todoText })).toBeVisible()
+
+	await page1
+		.getByRole("button", { name: `Delete ${todoText}`, exact: true })
+		.click()
+	await expect(page1.getByRole("checkbox", { name: todoText })).toHaveCount(0)
+	await expect(page2.getByRole("checkbox", { name: todoText })).toHaveCount(0)
+	await page2.reload()
+	await page2.getByRole("checkbox").first().waitFor()
+	await expect(page2.getByRole("checkbox", { name: todoText })).toHaveCount(0)
+})
```

```source-diff:environment:examples/todo/apps/web/e2e/fixtures.ts
diff --git a/examples/todo/apps/web/e2e/fixtures.ts b/examples/todo/apps/web/e2e/fixtures.ts
new file mode 100644
index 0000000..e4d3dad
--- /dev/null
+++ b/examples/todo/apps/web/e2e/fixtures.ts
@@ -0,0 +1,61 @@
+import { test as baseTest } from "@playwright/test"
+import * as errore from "errore"
+import events from "node:events"
+import fs from "node:fs/promises"
+import os from "node:os"
+import path from "node:path"
+import { createServer } from "vite"
+import { startTodoServer } from "../../server/src/startTodoServer.js"
+import { createTodoViteConfig } from "../vite.config.js"
+
+class TodoFixtureError extends errore.createTaggedError({
+	name: "TodoFixtureError",
+	message: "Todo fixture failed to $operation",
+}) {}
+
+export const test = baseTest.extend({
+	// Playwright requires destructured fixture dependencies, even when empty.
+	// oxlint-disable-next-line no-empty-pattern
+	baseURL: async ({}, use) => {
+		await using cleanup = new errore.AsyncDisposableStack()
+		const directory = await fs
+			.mkdtemp(path.join(os.tmpdir(), "tandem-todo-e2e-"))
+			.catch(
+				(cause) =>
+					new TodoFixtureError({ operation: "create data directory", cause }),
+			)
+		if (directory instanceof Error) throw directory
+		cleanup.defer(() => fs.rm(directory, { recursive: true, force: true }))
+
+		const api = await startTodoServer({
+			filePath: path.join(directory, "tandem.json"),
+			port: 0,
+		})
+		cleanup.defer(() => api.close())
+		const web = await createServer({
+			...createTodoViteConfig({ serverUrl: api.url, port: 0 }),
+			configFile: false,
+			cacheDir: path.join(directory, "vite"),
+		}).catch(
+			(cause) =>
+				new TodoFixtureError({ operation: "create Vite server", cause }),
+		)
+		if (web instanceof Error) throw web
+		cleanup.defer(() => web.close())
+		const httpServer = web.httpServer
+		if (httpServer === null)
+			throw new TodoFixtureError({ operation: "create HTTP server" })
+		const ready = events
+			.once(httpServer, "listening")
+			.catch((cause) => new TodoFixtureError({ operation: "listen", cause }))
+		// Vite's listen() substitutes its default for port 0. Its public HTTP
+		// server accepts 0 and still runs Vite's initialization before listening.
+		httpServer.listen(0, "127.0.0.1")
+		const listening = await ready
+		if (listening instanceof Error) throw listening
+		const address = httpServer.address()
+		if (address === null || typeof address === "string")
+			throw new TodoFixtureError({ operation: "read Vite URL" })
+		await use(`http://127.0.0.1:${address.port}`)
+	},
+})
```

```source-diff:api-host:examples/todo/apps/server/src/startTodoServer.ts
diff --git a/examples/todo/apps/server/src/startTodoServer.ts b/examples/todo/apps/server/src/startTodoServer.ts
new file mode 100644
index 0000000..aa60160
--- /dev/null
+++ b/examples/todo/apps/server/src/startTodoServer.ts
@@ -0,0 +1,77 @@
+import { serve } from "@hono/node-server"
+import * as errore from "errore"
+import { createTodoApp } from "./app.js"
+
+class TodoServerStartupError extends errore.createTaggedError({
+	name: "TodoServerStartupError",
+	message: "Todo server failed to $operation",
+}) {}
+
+async function openTodoServer({
+	filePath,
+	port,
+}: {
+	filePath: string
+	port: number
+}) {
+	await using cleanup = new errore.AsyncDisposableStack()
+	const service = await createTodoApp({ filePath })
+	if (service instanceof Error) return service
+	cleanup.defer(() => service.close())
+
+	const server = errore.try({
+		try: () => serve({ fetch: service.app.fetch, hostname: "127.0.0.1", port }),
+		catch: (cause) =>
+			new TodoServerStartupError({ operation: "listen", cause }),
+	})
+	if (server instanceof Error) return server
+	cleanup.defer(async () => {
+		if (!server.listening) return
+		const closed = await new Promise<TodoServerStartupError | undefined>(
+			(resolve) => {
+				server.close((cause) =>
+					resolve(
+						cause
+							? new TodoServerStartupError({ operation: "stop", cause })
+							: undefined,
+					),
+				)
+			},
+		)
+		if (closed instanceof Error) throw closed
+	})
+	const listening = await new Promise<TodoServerStartupError | undefined>(
+		(resolve) => {
+			const onListening = () => {
+				server.off("error", onError)
+				resolve(undefined)
+			}
+			const onError = (cause: Error) => {
+				server.off("listening", onListening)
+				resolve(new TodoServerStartupError({ operation: "listen", cause }))
+			}
+			server.once("listening", onListening)
+			server.once("error", onError)
+		},
+	)
+	if (listening instanceof Error) return listening
+
+	const address = server.address()
+	if (address === null || typeof address === "string") {
+		return new TodoServerStartupError({ operation: "read listening address" })
+	}
+	const lifetime = cleanup.move()
+	return {
+		url: `http://127.0.0.1:${address.port}`,
+		close: () => lifetime.disposeAsync(),
+	}
+}
+
+export async function startTodoServer(options: {
+	filePath: string
+	port: number
+}) {
+	const server = await openTodoServer(options)
+	if (server instanceof Error) throw server
+	return server
+}
```

```source-diff:vite:examples/todo/apps/web/vite.config.ts
diff --git a/examples/todo/apps/web/vite.config.ts b/examples/todo/apps/web/vite.config.ts
index 6de3a80..149b56d 100644
--- a/examples/todo/apps/web/vite.config.ts
+++ b/examples/todo/apps/web/vite.config.ts
@@ -1,24 +1,38 @@
 import { fileURLToPath } from "node:url"
 import react from "@vitejs/plugin-react"
-import { defineConfig } from "vite"
+import { defineConfig, type UserConfig } from "vite"
 
 const workspaceRoot = fileURLToPath(new URL("../../../..", import.meta.url))
-const serverPort = process.env.TANDEM_TODO_SERVER_PORT ?? "8787"
 
-export default defineConfig({
-	plugins: [react()],
-	resolve: {
-		alias: {
-			"@tanishqkancharla/tandem-core/internal": `${workspaceRoot}/packages/core/src/internal.ts`,
-			"@tanishqkancharla/tandem-core": `${workspaceRoot}/packages/core/src/index.ts`,
-			"@tanishqkancharla/tandem-react": `${workspaceRoot}/packages/react/src/index.ts`,
+export function createTodoViteConfig({
+	serverUrl,
+	port,
+}: {
+	serverUrl: string
+	port: number
+}): UserConfig {
+	return {
+		root: fileURLToPath(new URL(".", import.meta.url)),
+		plugins: [react()],
+		resolve: {
+			alias: {
+				"@tanishqkancharla/tandem-core/internal": `${workspaceRoot}/packages/core/src/internal.ts`,
+				"@tanishqkancharla/tandem-core": `${workspaceRoot}/packages/core/src/index.ts`,
+				"@tanishqkancharla/tandem-react": `${workspaceRoot}/packages/react/src/index.ts`,
+			},
 		},
-	},
-	server: {
-		port: Number(process.env.TANDEM_TODO_WEB_PORT ?? 5174),
-		strictPort: true,
-		proxy: {
-			"/api": `http://127.0.0.1:${serverPort}`,
+		server: {
+			host: "127.0.0.1",
+			port,
+			strictPort: true,
+			proxy: { "/api": serverUrl },
 		},
-	},
-})
+	}
+}
+
+export default defineConfig(() =>
+	createTodoViteConfig({
+		serverUrl: `http://127.0.0.1:${process.env.TANDEM_TODO_SERVER_PORT ?? 8787}`,
+		port: Number(process.env.TANDEM_TODO_WEB_PORT ?? 5174),
+	}),
+)
```

```source-diff:todo-ui:examples/todo/apps/web/e2e/todo.spec.ts
diff --git a/examples/todo/apps/web/e2e/todo.spec.ts b/examples/todo/apps/web/e2e/todo.spec.ts
index 3df7b47..318b43e 100644
--- a/examples/todo/apps/web/e2e/todo.spec.ts
+++ b/examples/todo/apps/web/e2e/todo.spec.ts
@@ -1,138 +1,48 @@
-import { expect, test as baseTest, type Page } from "@playwright/test"
+import { expect } from "@playwright/test"
+import { test as appTest } from "./fixtures.js"
 
-const test = baseTest.extend<{ page1: Page; page2: Page }>({
-	page1: async ({ page }, use) => {
+const test = appTest.extend({
+	page: async ({ page }, use) => {
 		await page.goto("/")
 		await page
 			.getByRole("checkbox", { name: "Build something with Tandem" })
 			.waitFor()
 		await use(page)
 	},
-	page2: async ({ baseURL, browser }, use) => {
-		const context = await browser.newContext({ baseURL })
-		const page = await context.newPage()
-		await page.goto("/")
-		await page
-			.getByRole("checkbox", { name: "Build something with Tandem" })
-			.waitFor()
-		await use(page)
-		await context.close()
-	},
 })
 
-async function deleteTodoAndWaitForSync({
-	page1,
-	page2,
-	todoText,
-}: {
-	page1: Page
-	page2: Page
-	todoText: string
-}) {
-	await page2.getByRole("checkbox", { name: todoText }).waitFor()
-	await page1.getByRole("button", { name: `Delete ${todoText}` }).click()
-	await page1
-		.getByRole("checkbox", { name: todoText })
-		.waitFor({ state: "detached" })
-	await page2
-		.getByRole("checkbox", { name: todoText })
-		.waitFor({ state: "detached" })
-}
-
-function uniqueTodoText(label: string) {
-	return `${label} ${Date.now()}-${crypto.randomUUID()}`
-}
-
-test("renders the todos seeded by the Hono server", async ({ page1 }) => {
+test("renders the todos seeded by the Hono server", async ({ page }) => {
 	await expect(
-		page1.getByRole("checkbox", { name: "Build something with Tandem" }),
+		page.getByRole("checkbox", { name: "Build something with Tandem" }),
 	).not.toBeChecked()
 	await expect(
-		page1.getByRole("checkbox", { name: "Style it with Maui color tokens" }),
+		page.getByRole("checkbox", { name: "Style it with Maui color tokens" }),
 	).toBeChecked()
-	await expect(page1.getByText("1 remaining")).toBeVisible()
+	await expect(page.getByText("1 remaining")).toBeVisible()
 })
 
-test("ignores blank todos and normalizes submitted text", async ({
-	page1,
-	page2,
-}) => {
-	const todoInput = page1.getByLabel("New todo")
-	const initialTodoCount = await page1.getByRole("checkbox").count()
-
+test("ignores blank todos and normalizes submitted text", async ({ page }) => {
+	const todoInput = page.getByLabel("New todo")
+	const initialTodoCount = await page.getByRole("checkbox").count()
 	await todoInput.fill("   ")
-	await page1.getByRole("button", { name: "Add" }).click()
-	await expect(page1.getByRole("checkbox")).toHaveCount(initialTodoCount)
+	await page.getByRole("button", { name: "Add", exact: true }).click()
+	await expect(page.getByRole("checkbox")).toHaveCount(initialTodoCount)
 	await expect(todoInput).toHaveValue("")
 
-	const todoText = uniqueTodoText("Trimmed todo")
+	const todoText = `Trimmed todo ${crypto.randomUUID()}`
 	await todoInput.fill(`  ${todoText}  `)
 	await todoInput.press("Enter")
-
-	await expect(page1.getByRole("checkbox", { name: todoText })).toBeVisible()
+	await expect(page.getByRole("checkbox", { name: todoText })).toBeVisible()
 	await expect(todoInput).toHaveValue("")
-	await expect(page1.getByRole("checkbox").first()).toHaveAccessibleName(
+	await expect(page.getByRole("checkbox").first()).toHaveAccessibleName(
 		todoText,
 	)
-	await deleteTodoAndWaitForSync({ page1, page2, todoText })
-})
-
-test("persists completion and remaining count across reloads", async ({
-	page1,
-	page2,
-}) => {
-	const todoText = uniqueTodoText("Completion todo")
-	await page1.getByLabel("New todo").fill(todoText)
-	await page1.getByRole("button", { name: "Add" }).click()
-
-	const checkbox = page1.getByRole("checkbox", { name: todoText })
-	await expect(checkbox).not.toBeChecked()
-	await expect(page1.getByText("2 remaining")).toBeVisible()
-
-	await page1.locator("label").filter({ hasText: todoText }).click()
-	await expect(checkbox).toBeChecked()
-	await expect(page1.getByText("1 remaining")).toBeVisible()
-
-	await expect(page2.getByRole("checkbox", { name: todoText })).toBeChecked()
-
-	await page1.reload()
-	await expect(page1.getByRole("checkbox", { name: todoText })).toBeChecked()
-	await expect(page1.getByText("1 remaining")).toBeVisible()
-	await deleteTodoAndWaitForSync({ page1, page2, todoText })
 })
 
-test("persists deletion across reloads", async ({ page1, page2 }) => {
-	const todoText = uniqueTodoText("Deleted todo")
-	await page1.getByLabel("New todo").fill(todoText)
-	await page1.getByRole("button", { name: "Add" }).click()
-	await expect(page1.getByRole("checkbox", { name: todoText })).toBeVisible()
-
-	await deleteTodoAndWaitForSync({ page1, page2, todoText })
-	await page2.reload()
-	await expect(page2.getByRole("checkbox", { name: todoText })).toHaveCount(0)
-})
-
-test("syncs changes in both directions between browser clients", async ({
-	page1,
-	page2,
-}) => {
-	const todoText = uniqueTodoText("Shared todo")
-	await page1.getByLabel("New todo").fill(todoText)
-	await page1.getByRole("button", { name: "Add" }).click()
-
-	const checkbox = page1.getByRole("checkbox", { name: todoText })
-	await expect(checkbox).toBeVisible()
-	await expect(checkbox).not.toBeChecked()
-	const observerCheckbox = page2.getByRole("checkbox", {
-		name: todoText,
-	})
-	await expect(observerCheckbox).toBeVisible()
-	await expect(observerCheckbox).not.toBeChecked()
-
-	await page2.locator("label").filter({ hasText: todoText }).click()
-	await expect(observerCheckbox).toBeChecked()
-	await expect(checkbox).toBeChecked()
-
-	await page1.getByRole("button", { name: `Delete ${todoText}` }).click()
-	await expect(page2.getByRole("checkbox", { name: todoText })).toHaveCount(0)
+test("updates the remaining count when completing a todo", async ({ page }) => {
+	await page
+		.locator("label")
+		.filter({ hasText: "Build something with Tandem" })
+		.click()
+	await expect(page.getByText("0 remaining")).toBeVisible()
 })
```

```source-diff:todo-runner:examples/todo/apps/web/playwright.config.ts
diff --git a/examples/todo/apps/web/playwright.config.ts b/examples/todo/apps/web/playwright.config.ts
index a3ef907..4ee380d 100644
--- a/examples/todo/apps/web/playwright.config.ts
+++ b/examples/todo/apps/web/playwright.config.ts
@@ -1,45 +1,9 @@
-import os from "node:os"
-import path from "node:path"
-import { fileURLToPath } from "node:url"
 import { defineConfig, devices } from "@playwright/test"
 
-const webDirectory = fileURLToPath(new URL(".", import.meta.url))
-const serverDirectory = fileURLToPath(new URL("../server", import.meta.url))
-const dataFile = path.join(os.tmpdir(), `tandem-todo-e2e-${process.pid}.json`)
-const serverPort = process.env.TANDEM_TODO_SERVER_PORT ?? "8787"
-const webPort = process.env.TANDEM_TODO_WEB_PORT ?? "5174"
-const baseURL = `http://127.0.0.1:${webPort}`
-
 export default defineConfig({
 	testDir: "./e2e",
 	fullyParallel: false,
 	workers: 1,
-	use: {
-		baseURL,
-		trace: "retain-on-failure",
-	},
-	projects: [
-		{
-			name: "chromium",
-			use: { ...devices["Desktop Chrome"] },
-		},
-	],
-	webServer: [
-		{
-			command: "node_modules/.bin/tsx src/index.ts",
-			cwd: serverDirectory,
-			env: { PORT: serverPort, TANDEM_TODO_DATA_FILE: dataFile },
-			url: `http://127.0.0.1:${serverPort}/health`,
-			reuseExistingServer: false,
-			timeout: 120_000,
-		},
-		{
-			command: `node_modules/.bin/vite --host 127.0.0.1 --port ${webPort}`,
-			cwd: webDirectory,
-			env: { TANDEM_TODO_SERVER_PORT: serverPort },
-			url: baseURL,
-			reuseExistingServer: false,
-			timeout: 120_000,
-		},
-	],
+	use: { trace: "retain-on-failure" },
+	projects: [{ name: "chromium", use: devices["Desktop Chrome"] }],
 })
```

### Phase 2: Define the Postgres integration boundary

**Today**

The server's persistence boundary provides tuple scans and commits. It does not define efficient queries over existing application tables, shared database transactions, or durable change positions across server instances.

**Proposed**

Choose between extending the server backend and implementing Postgres through `RemoteApi`. Record that choice and the concrete mapping, transaction, authorization, and cookie contracts before writing the integration.

Start with the path from a subscribed browser query to existing rows. The chosen boundary must name collection, ID, and field mappings, its supported SQL subset, and clear failures for unsupported operations:

```callstack
 TandemServer [[packages/server/src/TandemServer.ts#TandemServer]]
-├── executeScanWindowAsync # load collections before evaluating queries [[packages/core/src/query/executeQuery.ts#executeScanWindowAsync]]
-└── scan and commit tuples [[packages/server/src/storage/TandemServerStorage.ts#TandemServerStorageApi]]
+└── query and mutate mapped application tables through the selected boundary
```

Then specify atomic mutation effects and acknowledgments, consistent reads, cross-instance concurrency, authenticated read/write scope, durable cookies, resets, and deletion/window-exit behavior. Completion means this spec names the chosen types and owning files clearly enough to implement phases 3–5 without guessing their contracts.

### Phase 3: Implement mapped reads and atomic writes

**Today**

There is no implemented Postgres mapping for native application tables. Merely moving encoded tuples into Postgres would retain the current query execution behavior.

**Proposed**

Execute supported queries in SQL and insert, update, or delete native rows through the phase-2 boundary. Commit mutation effects and durable acknowledgments atomically so independent instances cannot apply the same mutation twice.

A retry must consult durable mutation state inside the same transaction that would change application rows. It must not overwrite a newer write from another client. The intended ordering is:

```mermaid
flowchart LR
    P[Receive a mutation] --> T[Begin the database transaction]
    T --> A[Coordinate the durable acknowledgment]
    A -->|already applied| R[Return the prior outcome]
    A -->|next mutation| W[Write mapped application rows]
    W --> C[Commit effects and acknowledgment together]
```

Keep expected internal failures as error values and exported consumer APIs as ordinary success values or thrown/rejected errors. Verify results through the public boundary against isolated real Postgres, including concurrent instances, duplicate mutations, and retries after another client's write. Existing JSON-storage tests remain in place.

### Phase 4: Make pull recovery independent of one process

**Today**

Storage retains mutation acknowledgments, but revisions and client view tracking belong to one server process. A restart or a pull routed elsewhere cannot rely on that instance's remembered view.

**Proposed**

Implement the durable cookie and reset contract selected in phase 2. Read patch data and mutation acknowledgments consistently so a browser recovers the correct view after process loss or a missed response.

A request arriving at a different instance must either continue from a durable position or take the defined reset path:

```mermaid
flowchart LR
    C[Pull with a prior cookie] --> V[Validate its durable position]
    V -->|position retained| I[Read consistent authorized changes]
    V -->|reset required| R[Rebuild the authorized view]
    I --> P[Return patch, acknowledgment, and cookie]
    R --> P
```

Deletion and filtered or paginated window exits must remain visible after process loss. Verify restart, cross-instance pull, and lost-pull-response recovery through the public sync boundary, then update [[docs/server.md]] to state the implemented guarantees. Live connections and rebuildable caches may remain ephemeral.

### Phase 5: Observe existing database writers

**Today**

An ordinary API route, job, or SQL writer can change database rows without advancing a server process's revision or notifying its subscribed browsers.

**Proposed**

Detect committed database changes and prompt browsers to pull. Use the durable history or reset contract for correctness when notifications are missed.

Notifications wake the integration; they do not replace the durable catch-up path:

```mermaid
sequenceDiagram
    participant W as Existing writer
    participant D as Postgres
    participant S as Sync integration
    participant C as Browser
    W->>D: Commit an ordinary application write
    D-->>S: Signal committed changes
    S-->>C: Poke or polling detects a new position
    C->>S: Pull from the previous cookie
    S->>D: Read consistent authorized changes
    S-->>C: Return a patch and current cookie
```

The local Node host owns listener startup, reconnection, and cleanup. Verify external inserts, updates, and deletes, plus catch-up after the notification listener disconnects and reconnects. These checks must still pass when transient notifications are lost.

### Phase 6: Add the Next.js/Postgres consumer

**Today**

The only browser consumer is an all-Tandem todo app. There is no example showing ordinary authenticated CRUD and Tandem operating over the same existing tables.

**Proposed**

Build a small Next app with conventional CRUD routes and a separate Tandem screen. Keep its schema, mapping, route handlers, providers, and transport in the example, using public built Tandem exports.

Both paths retain the application's existing authority boundary and reach the same rows:

```mermaid
flowchart TD
    U[Derive scope from the authenticated session] --> A[Serve ordinary CRUD routes]
    U --> T[Serve Tandem push and pull]
    A --> DB[Read and write shared application tables]
    T --> B[Apply the Postgres integration]
    B --> DB
    C[Mount the browser client and provider] --> T
```

Add the Next workspace, shared application schema, table mapping, and local database setup. Validate requests and enforce read/write authorization on the server, while keeping database access and server-only dependencies out of browser bundles. Verify both screens manually before extracting any shared test setup.

### Phase 7: Run the shared suite against both apps

**Today**

The shared scenarios run one `vite-hono` project, and [[e2e/fixtures.ts]] directly imports the example's environment fixture. There is no second environment to select.

**Proposed**

Add the Next/Postgres project and select its actual environment setup while reusing the existing scenario bodies. Extract responsibilities shared by both working apps only when they are concrete.

Give both apps consistent accessible names for their task controls. A stack-specific fixture should configure and own its environment rather than forward an unchanged export:

```callstack
 run shared scenarios [[e2e/playwright.config.ts]]
-└── open the Vite/Hono environment directly [[e2e/fixtures.ts]]
+├── select and start the Vite/Hono environment
+└── select and start the Next/Postgres environment
```

Run sync and persistence against both projects with isolated per-test application data. Keep Next rendering, navigation, and provider-lifecycle checks beside the Next setup. Completion requires each project to pass independently and both to run together without changing or branching the shared browser workflows.

### Phase 8: Prove incremental adoption

**Today**

The existing browser workflows prove an app that uses Tandem for every todo operation. They do not prove coexistence with ordinary application APIs, background writers, or user authorization.

**Proposed**

Exercise the ordinary and Tandem screens over the same rows while retaining their existing session and access-control rules. Test user-visible convergence across those boundaries.

First write through the ordinary API and observe a subscribed Tandem browser. Then write through Tandem and refresh the ordinary screen through its normal UI:

```mermaid
flowchart LR
    A[Write through the ordinary API] --> DB[Commit shared application rows]
    DB --> T[Observe the change in subscribed Tandem UI]
    T --> W[Write through Tandem]
    W --> DB
    DB --> R[Refresh the ordinary screen and observe the change]
```

Also verify that external deletions disappear and authenticated users cannot read or write another user's records. Use HTTP when the API is the subject and rendered controls when the UI is the subject. Keep auth/provider checks in their stack-specific tests so the shared scenarios continue to describe one clear workflow.

### Phase 9: Wire focused commands and CI

**Today**

Workspace-scoped commands can run the shared browser suite and example tests. Phase 1 uses Vite development servers and source aliases; there is no dedicated browser CI workflow or Next/Postgres build path.

**Proposed**

Add a root E2E command with stack selection and dependency-aware production builds. Run browser checks in CI with real local Postgres while preserving the fast package test command.

The selected stack determines the dependencies to build and the environment to start:

```callstack
 run the selected E2E projects
+├── build library and example dependencies through Turbo [[turbo.json]]
+├── start production app hosts and an isolated database
+├── execute browser scenarios
+└── collect traces, logs, and reports on failure
```

Extend [[pnpm-workspace.yaml]] and [[package.json]] for the Next consumer and root command, configure the CI workflow, and verify one-stack and full-suite commands from a clean checkout. Phase 1 already ignores its reports; extend those rules as needed. Keep packed-install validation separate through [[scripts/publish-smoke.mjs]].

Supabase follows this milestone by reusing the scenarios and adding provider-specific session, authorization, connection, and notification checks. Local Supabase coverage and a verified hosted deployment remain distinct outcomes. Broader framework support and scale benchmarking remain follow-up work.

## References

- [[.agents/skills/generate-diffmap/SKILL.md]] — Current authoring and source-linking guidance.
- [[.agents/skills/testing/SKILL.md]] — Consumer-driven tests and fixture scope.
- [[.agents/skills/conventions/references/environments.md]] — Shared host construction and isolated runs.
- [[e2e/playwright.config.ts]] — Shared project selection.
- [[examples/todo/apps/web/e2e/fixtures.ts]] — Existing app environment and cleanup.
- [[examples/todo/apps/web/e2e/remote.spec.ts]] — Transport-specific boundary checks.
- [[packages/server/src/TandemServer.ts]] — Sync state and storage coordination.
- [[packages/server/src/TandemServerTransaction.ts]] — Current tuple-backed transactions.
- [[packages/server/src/storage/TandemServerStorage.ts]] — Persistence boundary.
- [[specs/retry-unacknowledged-pushes.md]] — Durable acknowledgments and pending-write limits.
- [[docs/roadmap.md]] — Storage, invalidation, and performance work.
