import { expect } from "bun:test"
import { Effect, Result, Stream } from "effect"
import { Headers } from "effect/unstable/http"
import { WebSocketExecutor } from "../src/route"
import { it } from "./lib/effect"

for (const binary of [false, true]) {
  for (const count of [128, 129]) {
    it.live(`WebSocket ${binary ? "binary" : "text"} burst of ${count} messages never silently truncates`, () =>
      Effect.gen(function* () {
        const disconnected = Promise.withResolvers<void>()
        const server = yield* Effect.acquireRelease(
          Effect.sync(() => Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch(request, server) {
              if (server.upgrade(request)) return
              return new Response("Upgrade required", { status: 426 })
            },
            websocket: {
              close() {
                disconnected.resolve()
              },
              message(socket) {
                Array.from({ length: count }, (_, index) => String(index)).forEach((message) => {
                  socket.send(binary ? new TextEncoder().encode(message) : message)
                })
                socket.close(1000)
              },
            },
          })),
          (server) => Effect.sync(() => {
            // Both socket close events are awaited below. Bun on Windows can leave
            // stop's promise pending after the WebSocket server has already closed.
            void server.stop(true)
            server.unref()
          }),
        )
        const url = `ws://127.0.0.1:${server.port}`
        const socket = new WebSocket(url)
        const closed = new Promise<void>((resolve) => socket.addEventListener("close", () => resolve(), { once: true }))
        const connection = yield* Effect.acquireRelease(
          WebSocketExecutor.fromWebSocket(socket, { url, headers: Headers.empty }),
          (connection) => connection.close,
        )
        yield* connection.sendText("start")
        // Pause the consumer until the complete burst arrives over the real socket.
        yield* Effect.promise(() => closed)
        yield* Effect.promise(() => disconnected.promise)
        const result = yield* connection.messages.pipe(Stream.runCollect, Effect.result)
        if (count > 128) {
          expect(Result.isFailure(result)).toBe(true)
          if (Result.isFailure(result)) {
            expect(result.failure.reason).toMatchObject({ _tag: "Transport", kind: "BufferOverflow" })
          }
          return
        }
        expect(Result.isSuccess(result)).toBe(true)
        if (Result.isSuccess(result)) {
          expect(result.success.map((value) => WebSocketExecutor.messageText(value, new TextDecoder())))
            .toEqual(Array.from({ length: count }, (_, index) => String(index)))
        }
      }),
      10_000,
    )
  }
}
