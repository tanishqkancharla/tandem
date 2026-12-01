import type { ClientApi, ClientId } from "@tanishqkancharla/tandem-core"
import * as errore from "errore"

export type TandemEventStreamArgs = {
	/** Registers the stream for pokes, such as `server.engine` or a wrapper around one. */
	engine: { connect(api: ClientApi): () => void }
	clientId: ClientId
	/** Aborts when the request ends. Cancelling the response body also closes the stream. */
	signal?: AbortSignal
	/** Milliseconds between keep-alive comments. Defaults to 15 seconds. */
	heartbeatInterval?: number
}

const encoder = new TextEncoder()
const readyFrame = encoder.encode("event: ready\ndata:\n\n")
const pokeFrame = encoder.encode("event: poke\ndata:\n\n")

const heartbeatFrame = encoder.encode(": keep-alive\n\n")

/**
 * Streams pokes to one client as server-sent events.
 *
 * Sends `ready` after the poke callback is registered and `poke` whenever
 * committed data may have changed. Both have empty data. Clients pull over the normal sync transport in response.
 */
export function createTandemEventStreamResponse({
	engine,
	clientId,
	signal,
	heartbeatInterval = 15_000,
}: TandemEventStreamArgs): Response {
	let controller!: ReadableStreamDefaultController<Uint8Array>
	let closed = false
	// A reader that falls behind gets one pending poke, not one frame per commit.
	let pokePending = false

	const enqueue = (frame: Uint8Array) => {
		if (!closed) controller.enqueue(frame)
	}
	const hasCapacity = () =>
		controller.desiredSize !== null && controller.desiredSize > 0
	const poke = () => {
		if (hasCapacity()) enqueue(pokeFrame)
		else pokePending = true
		return Promise.resolve()
	}

	const body = new ReadableStream<Uint8Array>({
		start: (streamController) => {
			controller = streamController
		},
		pull: () => {
			if (!pokePending) return
			pokePending = false
			enqueue(pokeFrame)
		},
		cancel: () => close(),
	})

	const disconnect = engine.connect({ clientId, poke })

	// Queued frames already keep the connection busy, so a stalled reader skips heartbeats.
	const heartbeat = setInterval(() => {
		if (hasCapacity()) enqueue(heartbeatFrame)
	}, heartbeatInterval)
	const close = () => {
		if (closed) return
		closed = true
		clearInterval(heartbeat)
		signal?.removeEventListener("abort", onAbort)
		// The consumer may have cancelled the body already.
		errore.try(() => controller.close())
		disconnect()
	}
	const onAbort = () => close()
	if (signal?.aborted) close()
	else {
		signal?.addEventListener("abort", onAbort, { once: true })
		enqueue(readyFrame)
	}

	return new Response(body, {
		headers: {
			"content-type": "text/event-stream; charset=utf-8",
			"cache-control": "no-cache, no-transform",
			"x-accel-buffering": "no",
		},
	})
}
