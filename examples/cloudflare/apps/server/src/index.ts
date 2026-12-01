import { tag, type ClientId } from "@tanishqkancharla/tandem-core"
import {
	TandemServer,
	createTandemEventStreamResponse,
	handleTandemRequest,
} from "@tanishqkancharla/tandem-server"
import { TandemServerD1Storage } from "@tanishqkancharla/tandem-server/sql"
import { schema, type AppSchema } from "./schema.js"

type Env = { DB: D1Database; SYNC: DurableObjectNamespace }

export class SyncObject {
	private readonly server: TandemServer<AppSchema, {}>

	constructor(_ctx: DurableObjectState, env: Env) {
		this.server = new TandemServer({
			schema,
			relations: {},
			storage: new TandemServerD1Storage({ schema, database: env.DB }),
		})
	}

	fetch(request: Request): Promise<Response> | Response {
		const url = new URL(request.url)
		if (request.method === "GET" && url.pathname === "/api/tandem/events") {
			const clientId = url.searchParams.get("clientId")
			if (!clientId) return new Response("Missing clientId", { status: 400 })
			return createTandemEventStreamResponse({
				engine: this.server.engine,
				clientId: tag<ClientId>(clientId),
				signal: request.signal,
			})
		}
		if (request.method !== "POST" || url.pathname !== "/api/tandem")
			return new Response("Not found", { status: 404 })
		return handleTandemRequest(this.server.backend, request)
	}
}

export default {
	fetch(request: Request, env: Env): Promise<Response> {
		// Put the application's authentication and authorization here, including
		// the SSE route. This example routes one application to one object.
		return env.SYNC.getByName("app").fetch(request)
	},
}
