import { tag } from "@tanishqkancharla/tandem-core"
import type { ClientApi, ClientId } from "@tanishqkancharla/tandem-core"
import { expect, onTestFinished, test, vi } from "vitest"
import {
	createTandemEventStreamResponse,
	TandemSyncEngine,
} from "../src/index.js"

type User = { id: string; name: string }
type TestSchema = { users: User }

function createEngine() {
	return new TandemSyncEngine<TestSchema, {}>({ relations: {} })
}

function readEvents(response: Response) {
	const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
	let buffered = ""
	return {
		reader,
		async next(): Promise<string | undefined> {
			for (;;) {
				const end = buffered.indexOf("\n\n")
				if (end !== -1) {
					const frame = buffered.slice(0, end)
					buffered = buffered.slice(end + 2)
					return frame
				}
				const { done, value } = await reader.read()
				if (done) return undefined
				buffered += value
			}
		},
	}
}

test("streams a ready event and then empty pokes for each commit", async () => {
	const engine = createEngine()
	const response = createTandemEventStreamResponse({
		engine,
		clientId: tag<ClientId>("observer"),
	})
	expect(response.status).toBe(200)
	expect(response.headers.get("content-type")).toBe(
		"text/event-stream; charset=utf-8",
	)
	expect(response.headers.get("cache-control")).toBe("no-cache, no-transform")
	const events = readEvents(response)

	// Ready arrives after registration, so a pull started from it sees later writes.
	expect(await events.next()).toBe("event: ready\ndata:")

	// A commit server code made pokes the stream, with no data.
	await engine.commit(["users"], undefined)
	expect(await events.next()).toBe("event: poke\ndata:")

	// So does another client's push.
	await engine.commit(["users"], tag<ClientId>("writer"))
	expect(await events.next()).toBe("event: poke\ndata:")

	await events.reader.cancel()
})

test("sends keep-alive comments while idle", async () => {
	const response = createTandemEventStreamResponse({
		engine: createEngine(),
		clientId: tag<ClientId>("idle"),
		heartbeatInterval: 5,
	})
	const events = readEvents(response)

	expect(await events.next()).toBe("event: ready\ndata:")
	expect(await events.next()).toBe(": keep-alive")

	await events.reader.cancel()
})

test("a stalled reader keeps one pending poke and no backlog of keep-alives", async () => {
	vi.useFakeTimers()
	onTestFinished(() => void vi.useRealTimers())
	const engine = createEngine()
	const response = createTandemEventStreamResponse({
		engine,
		clientId: tag<ClientId>("stalled"),
		heartbeatInterval: 1_000,
	})
	const reader = response.body!.getReader()
	const decoder = new TextDecoder()
	const next = async () => decoder.decode((await reader.read()).value)

	// Writes and heartbeat intervals pass while nothing reads the stream.
	for (const name of ["Ada", "Grace"]) await engine.commit(["users"], undefined)
	await vi.advanceTimersByTimeAsync(10_000)

	// Reading resumes with the queued ready event and one coalesced poke.
	expect(await next()).toBe("event: ready\ndata:\n\n")
	expect(await next()).toBe("event: poke\ndata:\n\n")

	// Nothing else was retained; the next frame waits for a fresh heartbeat.
	let received: string | undefined
	const pending = next().then((frame) => (received = frame))
	await vi.advanceTimersByTimeAsync(0)
	expect(received).toBeUndefined()
	await vi.advanceTimersByTimeAsync(1_000)
	await pending
	expect(received).toBe(": keep-alive\n\n")

	await reader.cancel()
})

test("closing the request or the body unregisters the stream", async () => {
	const engine = createEngine()
	let registrations = 0
	const counting = {
		connect: (api: ClientApi) => {
			const disconnect = engine.connect(api)
			registrations += 1
			return () => {
				registrations -= 1
				disconnect()
			}
		},
	}

	// Aborting the request ends the body and releases the registration.
	const request = new AbortController()
	const aborted = readEvents(
		createTandemEventStreamResponse({
			engine: counting,
			clientId: tag<ClientId>("aborted"),
			signal: request.signal,
		}),
	)
	expect(await aborted.next()).toBe("event: ready\ndata:")
	request.abort()
	expect(await aborted.next()).toBeUndefined()
	expect(registrations).toBe(0)

	// A client that drops the connection cancels the body, which also releases it.
	const cancelled = readEvents(
		createTandemEventStreamResponse({
			engine: counting,
			clientId: tag<ClientId>("cancelled"),
		}),
	)
	expect(await cancelled.next()).toBe("event: ready\ndata:")
	await cancelled.reader.cancel()
	expect(registrations).toBe(0)

	// A request aborted before the stream opens never stays registered.
	const early = new AbortController()
	early.abort()
	const response = createTandemEventStreamResponse({
		engine: counting,
		clientId: tag<ClientId>("early"),
		signal: early.signal,
	})
	expect(await readEvents(response).next()).toBeUndefined()
	expect(registrations).toBe(0)
})
