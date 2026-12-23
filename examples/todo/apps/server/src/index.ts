import * as errore from "errore"
import url from "node:url"
import { startTodoServer } from "./startTodoServer.js"

class TodoServerStartupError extends errore.createTaggedError({
	name: "TodoServerStartupError",
	message: "Todo server failed to $operation",
}) {}

async function start() {
	const port = Number(process.env.PORT ?? 8787)
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		return new TodoServerStartupError({ operation: "read PORT" })
	}
	const filePath =
		process.env.TANDEM_TODO_DATA_FILE ??
		url.fileURLToPath(new URL("../.data/tandem.json", import.meta.url))
	const server = await startTodoServer({ filePath, port }).catch(
		(cause) => new TodoServerStartupError({ operation: "start", cause }),
	)
	if (server instanceof Error) return server
	console.log(`Todo server listening on ${server.url}`)

	const shutdown = () => {
		process.off("SIGINT", shutdown)
		process.off("SIGTERM", shutdown)
		void server.close().catch((cause) => {
			console.error(new TodoServerStartupError({ operation: "close", cause }))
			process.exitCode = 1
		})
	}
	process.once("SIGINT", shutdown)
	process.once("SIGTERM", shutdown)
}

const started = await start()
if (started instanceof Error) {
	console.error(started)
	process.exitCode = 1
}
