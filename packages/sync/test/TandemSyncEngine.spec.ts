import {
	collection,
	defineRelations,
	defineSchema,
	tag,
} from "@tanishqkancharla/tandem-core"
import type { ClientId, ScanWindow } from "@tanishqkancharla/tandem-core"
import { expect, test as baseTest } from "vitest"
import { TandemSyncEngine } from "../src/index.js"

type Thread = { id: string; title: string }
type Message = {
	id: string
	threadId: string
	text: string
	createdAt: number
}
type ChatSchema = { threads: Thread; messages: Message }

const schema = defineSchema({
	threads: collection<Thread>({ fields: ["id", "title"] }),
	messages: collection<Message>({
		fields: ["id", "threadId", "text", "createdAt"],
	}),
})

const relations = defineRelations(schema, ({ many }) => ({
	threads: { messages: many("messages", { from: "id", to: "threadId" }) },
}))

type ChatEngine = TandemSyncEngine<ChatSchema, typeof relations>

const test = baseTest.extend<{
	engine: ChatEngine
	/** Connects a client, sets its window, and counts the pokes it receives. */
	viewer: (
		name: string,
		window: ScanWindow<ChatSchema> | undefined,
	) => Promise<number[]>
}>({
	engine: async ({}, use) => {
		const engine = new TandemSyncEngine<ChatSchema, typeof relations>({
			relations,
		})
		await use(engine)
		engine.close()
	},
	viewer: async ({ engine }, use) => {
		await use(async (name, window) => {
			const pokes: number[] = []
			const clientId = tag<ClientId>(name)
			engine.connect({
				clientId,
				poke: () => {
					pokes.push(pokes.length + 1)
					return Promise.resolve()
				},
			})
			if (window) await engine.setWindow(clientId, window)
			return pokes
		})
	},
})

test("a commit pokes each client whose window reads a collection it wrote", async ({
	engine,
	viewer,
}) => {
	const threadOne = await viewer("thread-one", [
		{ collection: "messages", where: [["threadId", "=", "thread-1"]] },
	])
	const threadTitles = await viewer("titles", [{ collection: "threads" }])
	const withMessages = await viewer("with-messages", [
		{
			collection: "threads",
			where: [["id", "=", "thread-1"]],
			with: { messages: { collection: "messages" } },
		},
	])

	// A message in another thread pokes every client that reads messages,
	// including through an include, and no client that reads only threads.
	await engine.commit(["messages"], undefined)

	expect(threadOne).toEqual([1])
	expect(withMessages).toEqual([1])
	expect(threadTitles).toEqual([])

	// A thread write pokes the clients that read threads.
	await engine.commit(["threads"], undefined)

	expect(threadTitles).toEqual([1])
	expect(withMessages).toEqual([1, 2])
	expect(threadOne).toEqual([1])
})

test("the pusher hears its own commit even outside its window", async ({
	engine,
	viewer,
}) => {
	const pusher = await viewer("pusher", [{ collection: "threads" }])
	const other = await viewer("other", [{ collection: "threads" }])

	// The pusher's pull acknowledges the mutation, so it must hear of it.
	await engine.commit(["messages"], tag<ClientId>("pusher"))

	expect(pusher).toEqual([1])
	expect(other).toEqual([])

	// A refused push writes only the acknowledgement; the pusher still hears.
	await engine.commit([], tag<ClientId>("pusher"))

	expect(pusher).toEqual([1, 2])
	expect(other).toEqual([])
})

test("a client with no window yet hears every commit", async ({
	engine,
	viewer,
}) => {
	const pokes = await viewer("fresh", undefined)

	await engine.commit(["threads"], undefined)
	await engine.commit([], undefined)

	expect(pokes).toEqual([1, 2])
})

test("the engine keeps the collections a window read, even if the caller changes its array later", async ({
	engine,
	viewer,
}) => {
	const window: ScanWindow<ChatSchema> = [
		{ collection: "messages", where: [["threadId", "=", "thread-1"]] },
	]
	const pokes = await viewer("in-process", window)

	// A transport refused the pull for threads, so the window never read it.
	window.push({ collection: "threads" })
	await engine.commit(["threads"], undefined)

	expect(pokes).toEqual([])
})

test("closing a client's last connection forgets its window and reports it once", async () => {
	const disconnected: ClientId[] = []
	const tracked = new TandemSyncEngine<ChatSchema, typeof relations>({
		relations,
		onDisconnect: (clientId) => disconnected.push(clientId),
	})
	const clientId = tag<ClientId>("tabs")
	const pokes: number[] = []
	const poke = () => {
		pokes.push(pokes.length + 1)
		return Promise.resolve()
	}
	const first = tracked.connect({ clientId, poke })
	const second = tracked.connect({ clientId, poke })
	await tracked.setWindow(clientId, [{ collection: "threads" }])

	// One of two connections closing keeps the window.
	first()
	first()
	await tracked.commit(["messages"], undefined)

	expect(disconnected).toEqual([])
	expect(pokes).toEqual([])

	// The last one forgets it, so a reconnect hears every commit until it
	// sets a window again.
	second()
	tracked.connect({ clientId, poke })
	await tracked.commit(["messages"], undefined)

	expect(disconnected).toEqual([clientId])
	expect(pokes).toEqual([1])
	tracked.close()
})

test("a window set after the last connection closed is not kept for a reconnect", async ({
	engine,
}) => {
	const clientId = tag<ClientId>("late")
	const pokes: number[] = []
	const poke = () => {
		pokes.push(pokes.length + 1)
		return Promise.resolve()
	}
	const disconnect = engine.connect({ clientId, poke })
	disconnect()

	// A pull that finishes after the disconnect reports its window.
	await engine.setWindow(clientId, [{ collection: "threads" }])
	engine.connect({ clientId, poke })
	await engine.commit(["messages"], undefined)

	expect(pokes).toEqual([1])
})

test("invalidateAll pokes every connected client", async ({
	engine,
	viewer,
}) => {
	const threads = await viewer("threads", [{ collection: "threads" }])
	const messages = await viewer("messages", [{ collection: "messages" }])

	await engine.invalidateAll()

	expect(threads).toEqual([1])
	expect(messages).toEqual([1])
})
