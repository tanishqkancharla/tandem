import { serve } from "@hono/node-server"
import * as errore from "errore"
import { createTodoApp } from "./app.js"

class TodoServerStartupError extends errore.createTaggedError({
	name: "TodoServerStartupError",
	message: "Todo server failed to $operation",
}) {}

async function openTodoServer({
	filePath,
	port,
}: {
	filePath: string
	port: number
}) {
	await using cleanup = new errore.AsyncDisposableStack()
	const service = await createTodoApp({ filePath })
	if (service instanceof Error) return service
	cleanup.defer(() => service.close())

	const server = errore.try({
		try: () => serve({ fetch: service.app.fetch, hostname: "127.0.0.1", port }),
		catch: (cause) =>
			new TodoServerStartupError({ operation: "listen", cause }),
	})
	if (server instanceof Error) return server
	cleanup.defer(async () => {
		if (!server.listening) return
		const closed = await new Promise<TodoServerStartupError | undefined>(
			(resolve) => {
				server.close((cause) =>
					resolve(
						cause
							? new TodoServerStartupError({ operation: "stop", cause })
							: undefined,
					),
				)
			},
		)
		if (closed instanceof Error) throw closed
	})
	const listening = await new Promise<TodoServerStartupError | undefined>(
		(resolve) => {
			const onListening = () => {
				server.off("error", onError)
				resolve(undefined)
			}
			const onError = (cause: Error) => {
				server.off("listening", onListening)
				resolve(new TodoServerStartupError({ operation: "listen", cause }))
			}
			server.once("listening", onListening)
			server.once("error", onError)
		},
	)
	if (listening instanceof Error) return listening
	// Open event streams keep the HTTP server from closing, so end them first.
	cleanup.defer(() => service.endEventStreams())

	const address = server.address()
	if (address === null || typeof address === "string") {
		return new TodoServerStartupError({ operation: "read listening address" })
	}
	const lifetime = cleanup.move()
	return {
		url: `http://127.0.0.1:${address.port}`,
		close: () => lifetime.disposeAsync(),
	}
}

export async function startTodoServer(options: {
	filePath: string
	port: number
}) {
	const server = await openTodoServer(options)
	if (server instanceof Error) throw server
	return server
}
