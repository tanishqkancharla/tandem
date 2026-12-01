import type {
	AnyMutators,
	AnyRelations,
	AnySchema,
	Mutation,
	RemoteApi,
	RuntimeSchemaDefinition,
} from "@tanishqkancharla/tandem-core"
import { MutationApi } from "@tanishqkancharla/tandem-core"
import * as errore from "errore"
import type {
	TandemBackend,
	TandemBackendPushOptions,
} from "./TandemBackend.js"

class TandemRequestError extends errore.createTaggedError({
	name: "TandemRequestError",
	message: "Invalid Tandem request: $detail",
}) {}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

type SyncRequest<Schema extends AnySchema> =
	| { action: "push"; args: Parameters<RemoteApi<Schema>["push"]>[0] }
	| { action: "pull"; args: Parameters<RemoteApi<Schema>["pull"]>[0] }

/** Checks the `{ action, args }` envelope and decodes push mutations. */
function readSyncRequest<Schema extends AnySchema>(
	body: unknown,
	schema: RuntimeSchemaDefinition<Schema>,
): SyncRequest<Schema> | TandemRequestError {
	if (!isRecord(body) || !isRecord(body.args))
		return new TandemRequestError({ detail: "expected { action, args }" })
	const { action, args } = body
	if (typeof args.clientId !== "string")
		return new TandemRequestError({ detail: "clientId must be a string" })
	if (action === "pull") {
		if (!Array.isArray(args.scanWindow))
			return new TandemRequestError({ detail: "scanWindow must be an array" })
		const unknownQuery = (args.scanWindow as unknown[]).find(
			(query) =>
				!isRecord(query) ||
				typeof query.collection !== "string" ||
				!Object.hasOwn(schema.collections, query.collection),
		)
		if (unknownQuery !== undefined)
			return new TandemRequestError({
				detail: "each scanWindow query must name a schema collection",
			})
		if (args.cookie !== undefined && typeof args.cookie !== "string")
			return new TandemRequestError({ detail: "cookie must be a string" })
		return { action, args } as SyncRequest<Schema>
	}
	if (action !== "push")
		return new TandemRequestError({ detail: "action must be push or pull" })
	if (!Array.isArray(args.mutations))
		return new TandemRequestError({ detail: "mutations must be an array" })
	const encoded = args.mutations as unknown[]
	// Decode every mutation before applying any, so a bad one applies nothing.
	const mutations = errore.try({
		try: () => {
			const codec = MutationApi.codec(schema)
			return encoded.map((mutation) => codec.decode(mutation))
		},
		catch: (cause) =>
			new TandemRequestError({ detail: "mutations did not decode", cause }),
	})
	if (mutations instanceof Error) return mutations
	return {
		action,
		args: { ...args, mutations } as {
			clientId: Parameters<RemoteApi<Schema>["push"]>[0]["clientId"]
			mutations: Mutation<Schema>[]
		},
	}
}

/**
 * Answers a sync POST whose JSON body is `{ action: "push" | "pull", args }`.
 * Push mutations go through the schema's collection codecs. Authenticate the
 * request first; `options.context` reaches named mutation hooks.
 */
export async function handleTandemRequest<
	Schema extends AnySchema,
	Relations extends AnyRelations<Schema>,
	Mutators extends AnyMutators<Schema>,
	RequestContext,
>(
	backend: TandemBackend<Schema, Relations, Mutators, RequestContext>,
	request: Request,
	options: TandemBackendPushOptions<RequestContext> = {},
): Promise<Response> {
	const body: unknown = await request
		.json()
		.catch(
			(cause) => new TandemRequestError({ detail: "body is not JSON", cause }),
		)
	const sync =
		body instanceof Error ? body : readSyncRequest(body, backend.schema)
	if (sync instanceof Error)
		return Response.json(
			{ error: "invalid-request", message: sync.message },
			{ status: 400 },
		)
	const result =
		sync.action === "push"
			? await backend.push(sync.args, options)
			: await backend.pull(sync.args)
	return Response.json(result)
}
