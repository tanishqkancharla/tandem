import { Gatekeeper } from "@tanishqkancharla/gatekeeper"
import {
	collection,
	defineRelations,
	defineSchema,
	tag,
} from "@tanishqkancharla/tandem-core"
import type {
	ClientId,
	MutationId,
	ScanWindow,
} from "@tanishqkancharla/tandem-core"
import { assert, expect, test as baseTest } from "vitest"
import { TandemServer } from "../src/index.js"
import { TestTandemStorage } from "./TandemStorage.fixture.js"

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

type ChatServer = TandemServer<ChatSchema, typeof relations>

const message = (id: string, overrides: Partial<Message> = {}): Message => ({
	id,
	threadId: "thread-1",
	text: `Message ${id}`,
	createdAt: 1,
	...overrides,
})

const test = baseTest.extend<{
	server: ChatServer
	/** Connects a client, pulls its window, and counts the pokes it receives. */
	viewer: (
		name: string,
		scanWindow: ScanWindow<ChatSchema>,
	) => Promise<number[]>
	commit: (write: Parameters<ChatServer["transaction"]>[0]) => Promise<void>
}>({
	server: async ({}, use) => {
		const server = new TandemServer({
			schema,
			relations,
			storage: new TestTandemStorage<ChatSchema>(),
		})
		await use(server)
		await server.close()
	},
	viewer: async ({ server }, use) => {
		await use(async (name, scanWindow) => {
			const pokes: number[] = []
			const clientId = tag<ClientId>(name)
			await server.connect({
				clientId,
				poke: () => {
					pokes.push(pokes.length + 1)
					return Promise.resolve()
				},
			})
			await server.pull({ clientId, scanWindow })
			return pokes
		})
	},
	commit: async ({ server }, use) => {
		await use((write) =>
			server.transaction(async (tx) => {
				await write(tx)
			}),
		)
	},
})

test("a commit pokes each viewer whose queries read a collection it changed", async ({
	server,
	viewer,
	commit,
}) => {
	await commit((tx) => {
		tx.set("threads", { id: "thread-1", title: "Open" })
		tx.set("messages", message("m1"))
	})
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

	// A message in another thread pokes every viewer that reads messages,
	// including through an include, and no viewer that reads only threads.
	await commit((tx) =>
		tx.set("messages", message("m2", { threadId: "thread-2" })),
	)
	expect(threadOne).toEqual([1])
	expect(withMessages).toEqual([1])
	expect(threadTitles).toEqual([])

	// A partial update pokes too; the pull it starts sends the full record.
	await server.transaction((viewTx) =>
		viewTx.update("threads", "thread-1", { title: "Renamed" }),
	)
	expect(threadTitles).toEqual([1])
	expect(withMessages).toEqual([1, 2])
	expect(threadOne).toEqual([1])
})

test("a commit that shifts an offset window pokes the viewer, without naming unseen records", async ({
	viewer,
	commit,
}) => {
	await commit((tx) => {
		tx.set("messages", message("m1", { createdAt: 1 }))
		tx.set("messages", message("m2", { createdAt: 2 }))
		tx.set("messages", message("m3", { createdAt: 3 }))
	})
	const pokes = await viewer("paged", [
		{
			collection: "messages",
			order: [["createdAt", "asc"]],
			offset: 1,
			limit: 1,
		},
	])

	// Removing a record before the page moves m3 into view.
	await commit((tx) => tx.remove("messages", "m1"))
	expect(pokes).toEqual([1])

	// So does inserting one before it.
	await commit((tx) => tx.set("messages", message("m0", { createdAt: 0 })))
	expect(pokes).toEqual([1, 2])
})

test("an ordinary commit runs no viewer's query", async () => {
	const reads = { scans: 0 }
	class CountingStorage extends TestTandemStorage<ChatSchema> {
		override scan(args?: Parameters<TestTandemStorage<ChatSchema>["scan"]>[0]) {
			reads.scans += 1
			return super.scan(args)
		}
	}
	const scansPerCommit = async (viewers: number) => {
		const storage = new CountingStorage()
		const server = new TandemServer({ schema, relations, storage })
		await server.transaction((seedTx) => {
			for (let index = 0; index < 500; index++)
				seedTx.set("messages", message(`m${index}`, { createdAt: index }))
		})
		for (let index = 0; index < viewers; index++) {
			const clientId = tag<ClientId>(`viewer-${index}`)
			await server.connect({ clientId, poke: () => Promise.resolve() })
			await server.pull({
				clientId,
				scanWindow: [
					{ collection: "messages", order: [["createdAt", "desc"]], limit: 50 },
				],
			})
		}
		reads.scans = 0
		await server.transaction((tx) => {
			tx.set("messages", message("m250", { text: "Edited" }))
		})
		const scans = reads.scans
		await server.close()
		return scans
	}

	// Watching clients add no reads to a commit.
	const alone = await scansPerCommit(0)
	expect(await scansPerCommit(10)).toBe(alone)
	expect(alone).toBeLessThanOrEqual(2)
})

test("a pull queued behind a commit when the last connection closes records no window", async ({
	server,
	commit,
}) => {
	const clientId = tag<ClientId>("revoked")
	const scanWindow: ScanWindow<ChatSchema> = [{ collection: "messages" }]
	const pokes: number[] = []
	const poke = () => {
		pokes.push(pokes.length + 1)
		return Promise.resolve()
	}
	const disconnect = await server.connect({ clientId, poke })
	await server.pull({ clientId, scanWindow })

	// A pull queued behind a commit runs after the connection closes.
	const committing = server.transaction((busyTx) => {
		busyTx.set("messages", message("other", { threadId: "thread-2" }))
	})
	const queuedPull = server.pull({ clientId, scanWindow })
	await disconnect()
	await Promise.all([committing, queuedPull])

	await server.connect({ clientId, poke })
	await commit((tx) => tx.set("messages", message("after-close")))
	expect(pokes).toEqual([1])
})

test("the backend tells the engine each pull's window and each push's pusher", async ({
	server,
	viewer,
}) => {
	const pusherPokes = await viewer("pusher", [{ collection: "threads" }])
	const otherPokes = await viewer("other", [{ collection: "threads" }])

	// The windows read only threads, so a message reaches only the pusher.
	await server.push({
		clientId: tag<ClientId>("pusher"),
		mutations: [
			{
				id: tag<MutationId>(1),
				ops: [{ type: "set", collection: "messages", value: message("m1") }],
			},
		],
	})

	expect(pusherPokes).toEqual([1])
	expect(otherPokes).toEqual([])

	// A refused mutation writes only its acknowledgement; the pusher still hears.
	await server.push({
		clientId: tag<ClientId>("pusher"),
		mutations: [
			{
				id: tag<MutationId>(2),
				ops: [],
				mutator: { name: "missing", args: {} },
			},
		],
	})

	expect(pusherPokes).toEqual([1, 2])
	expect(otherPokes).toEqual([])
})

test("a client's pull after its last connection closed sends every record again", async ({
	server,
	commit,
}) => {
	await commit((tx) => tx.set("messages", message("m1")))
	const clientId = tag<ClientId>("returning")
	const scanWindow: ScanWindow<ChatSchema> = [{ collection: "messages" }]
	const disconnect = await server.connect({
		clientId,
		poke: () => Promise.resolve(),
	})
	const first = await server.pull({ clientId, scanWindow })
	assert(!("error" in first))
	const unchanged = await server.pull({
		clientId,
		cookie: first.cookie,
		scanWindow,
	})
	assert(!("error" in unchanged))

	await disconnect()
	const after = await server.pull({
		clientId,
		cookie: unchanged.cookie,
		scanWindow,
	})

	// While connected, the same cookie gets only changes; after, the server
	// has forgotten the view and resets.
	expect(unchanged.patch).toEqual({ set: [], remove: [] })
	assert(!("error" in after))
	expect(after.patch).toMatchObject({
		reset: true,
		set: [{ value: message("m1") }],
	})
})

test("a commit right after a pull opens a snapshot still pokes a client switching windows", async () => {
	const base = new TestTandemStorage<ChatSchema>()
	await using harness = new Gatekeeper()
		.add("snapshot", () => ({
			freeze: async () => {
				const frozen = new TestTandemStorage<ChatSchema>()
				await frozen.commit({ set: await base.scan() })
				return frozen
			},
		}))
		.add("server", ({ snapshot }) => {
			const storage = {
				scan: base.scan.bind(base),
				commit: base.commit.bind(base),
				close: base.close.bind(base),
				transaction: async <T>(
					fn: (tx: Pick<typeof base, "scan" | "commit">) => Promise<T>,
					options: { readOnly: boolean },
				) => {
					const txStorage = options.readOnly ? await snapshot.freeze() : base
					return fn(txStorage)
				},
			}
			return new TandemServer({ schema, relations, storage })
		})
		.build()
	const clientId = tag<ClientId>("alice")
	const pokes: number[] = []
	await (
		await harness.server.connect({
			clientId,
			poke: () => {
				pokes.push(pokes.length + 1)
				return Promise.resolve()
			},
		})
	).result
	await (
		await harness.server.pull({
			clientId,
			scanWindow: [{ collection: "threads" }],
		})
	).result

	// Alice switches to messages; pause right after her snapshot freezes, then Bob commits.
	await harness.activateGates()
	const pulling = await harness.server.pull({
		clientId,
		scanWindow: [{ collection: "messages" }],
	})
	await pulling.continueTo("snapshot")
	const writing = await harness.server.transaction((tx) => {
		tx.set("messages", message("m1"))
	})
	await writing.continueToCompletion()
	await pulling.continueToCompletion()
	const pulled = await pulling.result

	// Alice's frozen snapshot missed m1, so she must have been poked to pull again.
	assert(!("error" in pulled))
	expect(pulled.patch.set).toEqual([])
	expect(pokes).toEqual([1])
	await (
		await harness.server.close()
	).result
})
