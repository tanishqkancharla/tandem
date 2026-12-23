import { test as baseTest } from "@playwright/test"
import * as errore from "errore"
import events from "node:events"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createServer } from "vite"
import { startTodoServer } from "../../server/src/startTodoServer.js"
import { createTodoViteConfig } from "../vite.config.js"

class TodoFixtureError extends errore.createTaggedError({
	name: "TodoFixtureError",
	message: "Todo fixture failed to $operation",
}) {}

export const test = baseTest.extend({
	// Playwright requires destructured fixture dependencies, even when empty.
	// oxlint-disable-next-line no-empty-pattern
	baseURL: async ({}, use) => {
		await using cleanup = new errore.AsyncDisposableStack()
		const directory = await fs
			.mkdtemp(path.join(os.tmpdir(), "tandem-todo-e2e-"))
			.catch(
				(cause) =>
					new TodoFixtureError({ operation: "create data directory", cause }),
			)
		if (directory instanceof Error) throw directory
		cleanup.defer(() => fs.rm(directory, { recursive: true, force: true }))

		const api = await startTodoServer({
			filePath: path.join(directory, "tandem.json"),
			port: 0,
		})
		cleanup.defer(() => api.close())
		const web = await createServer({
			...createTodoViteConfig({ serverUrl: api.url, port: 0 }),
			configFile: false,
			cacheDir: path.join(directory, "vite"),
		}).catch(
			(cause) =>
				new TodoFixtureError({ operation: "create Vite server", cause }),
		)
		if (web instanceof Error) throw web
		cleanup.defer(() => web.close())
		const httpServer = web.httpServer
		if (httpServer === null)
			throw new TodoFixtureError({ operation: "create HTTP server" })
		const ready = events
			.once(httpServer, "listening")
			.catch((cause) => new TodoFixtureError({ operation: "listen", cause }))
		// Vite's listen() substitutes its default for port 0. Its public HTTP
		// server accepts 0 and still runs Vite's initialization before listening.
		httpServer.listen(0, "127.0.0.1")
		const listening = await ready
		if (listening instanceof Error) throw listening
		const address = httpServer.address()
		if (address === null || typeof address === "string")
			throw new TodoFixtureError({ operation: "read Vite URL" })
		await use(`http://127.0.0.1:${address.port}`)
	},
})
