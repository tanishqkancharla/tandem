import { schema, type TodoSchema } from "@tandem/example-todo-shared"
import { tag, type ClientId } from "@tanishqkancharla/tandem-core"
import {
	createTandemEventStreamResponse,
	handleTandemRequest,
	TandemServer,
	TandemServerJsonFileStorage,
} from "@tanishqkancharla/tandem-server"
import * as errore from "errore"
import { Hono } from "hono"

class TodoHonoError extends errore.createTaggedError({
	name: "TodoHonoError",
	message: "Todo HTTP server failed to $operation",
}) {}

type TodoServer = TandemServer<TodoSchema, {}>

async function seedIfEmpty(server: TodoServer) {
	const todos = await server
		.query({ collection: "todos" })
		.catch((cause) => new TodoHonoError({ operation: "read seed data", cause }))
	if (todos instanceof Error) return todos
	if (todos.length > 0) return

	const tx = server.transact()
	tx.set("todos", {
		id: "welcome",
		text: "Build something with Tandem",
		complete: false,
		createdAt: Date.now(),
	})
	tx.set("todos", {
		id: "maui",
		text: "Style it with Maui color tokens",
		complete: true,
		createdAt: Date.now() - 1,
	})
	return server
		.commit(tx)
		.catch(
			(cause) => new TodoHonoError({ operation: "write seed data", cause }),
		)
}

async function createTodoServer({ filePath }: { filePath: string }) {
	const server = new TandemServer({
		schema,
		relations: {},
		storage: new TandemServerJsonFileStorage<TodoSchema>({ filePath }),
	})
	const seeded = await seedIfEmpty(server)
	if (!(seeded instanceof Error)) return server

	const closed = await server
		.close()
		.catch((cause) => new TodoHonoError({ operation: "close storage", cause }))
	if (closed instanceof Error) console.error(closed)
	return seeded
}

export async function createTodoApp({ filePath }: { filePath: string }) {
	const server = await createTodoServer({ filePath })
	if (server instanceof Error) return server

	// Long-lived streams would otherwise keep the HTTP server from closing.
	const eventStreams = new AbortController()
	const app = new Hono()
	app.get("/health", (context) => context.json({ status: "ok" }))
	app.get("/api/tandem/events", (context) => {
		const clientId = context.req.query("clientId")
		if (!clientId) {
			return context.json(
				{ error: "invalid-request", message: "Missing clientId" },
				400,
			)
		}
		return createTandemEventStreamResponse({
			engine: server.engine,
			clientId: tag<ClientId>(clientId),
			signal: AbortSignal.any([context.req.raw.signal, eventStreams.signal]),
		})
	})
	app.post("/api/tandem", (context) =>
		handleTandemRequest(server.backend, context.req.raw),
	)

	return {
		app,
		endEventStreams: () => eventStreams.abort(),
		close: () => {
			eventStreams.abort()
			return server.close()
		},
	}
}
