import {
	collection,
	defineSchema,
	type RemoteApi,
	t,
	TandemClient,
} from "@tanishqkancharla/tandem-core"
import type { TandemServer } from "@tanishqkancharla/tandem-server"
import * as errore from "errore"
import { expect, vi } from "vitest"
import { buildGatekeeperHarness, test } from "../fixtures.js"

type Message = { id: string; threadId: string; text: string }
type ChatSchema = { messages: Message }
type ChatServer = TandemServer<ChatSchema, {}>
type ChatClient = TandemClient<ChatSchema, {}>

const chatSchema = defineSchema({
	messages: collection({ id: t.id(), threadId: t.string(), text: t.string() }),
})

const reply = (text: string): Message => ({
	id: "reply",
	threadId: "thread-1",
	text,
})

/** Passes calls to the server, counting pulls and holding them on request. */
class HeldPulls {
	started = 0
	private held?: PromiseWithResolvers<void>

	constructor(private readonly server: ChatServer) {}

	readonly remote: RemoteApi<ChatSchema> = {
		connect: (client) => this.server.connect(client),
		pull: async (args) => {
			this.started += 1
			await this.held?.promise
			return this.server.pull(args)
		},
		push: (args) => this.server.push(args),
	}

	hold() {
		this.held = Promise.withResolvers()
	}

	release() {
		this.held?.resolve()
		this.held = undefined
	}
}

const liveTest = test.extend<{
	chat: ChatServer
	pulls: HeldPulls
	harness: ReturnType<typeof buildGatekeeperHarness<ChatSchema, ChatClient>>
	/** Text of each reply the client's subscription showed, in order. */
	seen: string[][]
	write: (text: string) => Promise<void>
}>({
	chat: async ({ makeRemote }, use) => {
		await use(makeRemote({ schema: chatSchema, relations: {} }))
	},
	pulls: async ({ chat }, use) => {
		const pulls = new HeldPulls(chat)
		await use(pulls)
		pulls.release()
	},
	harness: async ({ pulls }, use) => {
		await using cleanup = new errore.AsyncDisposableStack()
		await using harness = buildGatekeeperHarness({
			server: pulls.remote,
			createClient: (remote) => {
				const client = new TandemClient<ChatSchema, {}>({
					schema: chatSchema,
					remote,
					autoConnect: false,
					// No periodic pulls: only pokes start them.
					syncInterval: 0,
				})
				cleanup.defer(() => client.disconnect())
				return client
			},
		})
		await harness.client1.ready
		await harness.client1.connect()
		await use(harness)
		await harness.deactivateGatesAndSettle()
	},
	seen: async ({ harness }, use) => {
		const seen: string[][] = []
		harness.client1.subscribe({ collection: "messages" }, (messages) =>
			seen.push(messages.map(({ text }) => text)),
		)
		await (
			await harness.client1.pullFromRemote()
		).result
		await use(seen)
	},
	write: async ({ chat }, use) => {
		await use(async (text) => {
			const tx = chat.transact()
			tx.set("messages", reply(text))
			await chat.commit(tx)
		})
	},
})

liveTest(
	"each server commit reaches the client through the pull its poke starts",
	async ({ seen, write }) => {
		for (const text of ["Hel", "Hello", "Hello!"]) {
			await write(text)
			await vi.waitFor(() => expect(seen.at(-1)).toEqual([text]))
		}

		expect(seen.slice(-3)).toEqual([["Hel"], ["Hello"], ["Hello!"]])
	},
)

liveTest(
	"pokes that arrive during a pull share one follow-up pull, which reads the latest text",
	async ({ pulls, seen, write }) => {
		pulls.hold()
		const started = pulls.started
		await write("Hel")
		await vi.waitFor(() => expect(pulls.started).toBe(started + 1))

		// Two more commits poke the client while its pull waits.
		await write("Hello")
		await write("Hello!")
		pulls.release()
		await vi.waitFor(() => expect(seen.at(-1)).toEqual(["Hello!"]))
		await new Promise((resolve) => setTimeout(resolve, 20))

		expect(pulls.started).toBe(started + 2)
		expect(seen).not.toContainEqual(["Hello"])
	},
)
