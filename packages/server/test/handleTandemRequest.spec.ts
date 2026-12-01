import { collection, defineSchema, t } from "@tanishqkancharla/tandem-core"
import { expect, test as baseTest } from "vitest"
import { handleTandemRequest, TandemServer } from "../src/index.js"
import { TestTandemServerStorage } from "./TandemServerStorage.fixture.js"

type Todo = { id: string; text: string; done: boolean }
type TodoSchema = { todos: Todo }

const schema = defineSchema({
	todos: collection({ id: t.id(), text: t.string(), done: t.boolean() }),
})

const test = baseTest.extend<{
	/** Posts a body to the handler and returns the status and parsed JSON. */
	post: (body: unknown) => Promise<{ status: number; body: unknown }>
}>({
	post: async ({}, use) => {
		const server = new TandemServer({
			schema,
			relations: {},
			storage: new TestTandemServerStorage<TodoSchema>(),
		})
		await use(async (body) => {
			const response = await handleTandemRequest(
				server.backend,
				new Request("http://localhost/api/tandem", {
					method: "POST",
					body: typeof body === "string" ? body : JSON.stringify(body),
				}),
			)
			return { status: response.status, body: await response.json() }
		})
		await server.close()
	},
})

const pull = {
	action: "pull",
	args: { clientId: "c1", scanWindow: [{ collection: "todos" }] },
}

test("a push and a pull round-trip through the handler", async ({ post }) => {
	const pushed = await post({
		action: "push",
		args: {
			clientId: "c1",
			mutations: [
				{
					id: 1,
					ops: [
						{
							type: "set",
							collection: "todos",
							value: { id: "a", text: "Milk", done: false },
						},
					],
				},
			],
		},
	})

	const pulled = await post(pull)

	expect(pushed).toEqual({ status: 200, body: { ok: true } })
	expect(pulled).toMatchObject({
		status: 200,
		body: {
			lastMutationId: 1,
			patch: {
				set: [{ collection: "todos", value: { id: "a", text: "Milk" } }],
			},
		},
	})
})

test.for([
	["a body that is not JSON", "{"],
	["a missing envelope", { args: { clientId: "c1" } }],
	[
		"a numeric client ID",
		{ action: "pull", args: { clientId: 1, scanWindow: [] } },
	],
	[
		"a null query",
		{ action: "pull", args: { clientId: "c1", scanWindow: [null] } },
	],
	[
		"an unknown collection",
		{
			action: "pull",
			args: { clientId: "c1", scanWindow: [{ collection: "nope" }] },
		},
	],
	["an unknown action", { action: "delete", args: { clientId: "c1" } }],
] as const)("%s is an invalid request", async ([, body], { post }) => {
	const response = await post(body)

	expect(response.status).toBe(400)
	expect(response.body).toMatchObject({ error: "invalid-request" })
})

test("a push whose later mutation fails to decode applies none of them", async ({
	post,
}) => {
	const valid = {
		id: 1,
		ops: [
			{
				type: "set",
				collection: "todos",
				value: { id: "a", text: "Milk", done: false },
			},
		],
	}
	// A set with no record identity does not decode.
	const invalid = {
		id: 2,
		ops: [{ type: "set", collection: "todos", value: { text: "No ID" } }],
	}

	const pushed = await post({
		action: "push",
		args: { clientId: "c1", mutations: [valid, invalid] },
	})
	const pulled = await post(pull)

	expect(pushed).toMatchObject({
		status: 400,
		body: { error: "invalid-request" },
	})
	expect(pulled).toMatchObject({
		status: 200,
		body: { lastMutationId: 0, patch: { set: [] } },
	})
})
