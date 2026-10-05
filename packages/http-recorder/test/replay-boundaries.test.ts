import { expect, test } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Stream } from "effect"
import { FetchHttpClient, Headers, HttpClient, HttpClientRequest } from "effect/unstable/http"
import { Socket } from "effect/unstable/socket"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { HttpRecorderInternal } from "../src/internal"
import { requestDiff } from "../src/matching"

const secret = "sk-123456789012345678901234"

test("recording sends a one-shot request stream exactly once", async () => {
  const payload = "streamed upload 内容"
  const chunks = (function* () {
    yield new TextEncoder().encode(payload)
  })()
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => new Response(await request.text(), { headers: { "content-type": "text/plain" } }),
  })
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient
      const response = yield* http.execute(
        HttpClientRequest.post(`http://127.0.0.1:${server.port}/upload`).pipe(
          HttpClientRequest.bodyStream(Stream.fromIterable(chunks), { contentType: "text/plain" }),
        ),
      )
      return yield* response.text
    }).pipe(
      Effect.provide(
        HttpRecorderInternal.recordingLayer("upload", { mode: "record" }).pipe(
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(HttpRecorderInternal.Cassette.memory()),
        ),
      ),
    ),
  )
  expect(result).toBe(payload)
})

test("buffering a one-shot upload preserves binary bytes", async () => {
  const payload = new Uint8Array([0, 255, 128, 10, 13, 195, 40])
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(payload.subarray(0, 3))
      controller.enqueue(payload.subarray(3))
      controller.close()
    },
  })
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) =>
      new Response(await request.arrayBuffer(), { headers: { "content-type": "application/octet-stream" } }),
  })
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient
      const response = yield* http.execute(
        HttpClientRequest.post(`http://127.0.0.1:${server.port}/upload`).pipe(
          HttpClientRequest.bodyStream(
            Stream.fromReadableStream({ evaluate: () => stream, onError: (error) => error }),
            { contentType: "application/octet-stream" },
          ),
        ),
      )
      return new Uint8Array(yield* response.arrayBuffer)
    }).pipe(
      Effect.provide(
        HttpRecorderInternal.recordingLayer("binary-upload", { mode: "record" }).pipe(
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(HttpRecorderInternal.Cassette.memory()),
        ),
      ),
    ),
  )
  expect(result).toEqual(payload)
})

test("request differences redact secret-looking URLs on both sides", () => {
  const snapshot = { method: "GET", headers: {}, body: "" }
  const detail = requestDiff(
    { ...snapshot, url: `https://example.test/old/${secret}` },
    { ...snapshot, url: `https://example.test/new/${secret}` },
  ).join("\n")
  expect(detail).toContain("url:")
  expect(detail).not.toContain(secret)
})

for (const missing of [false, true]) {
  for (const custom of [false, true]) {
    test(`replay errors protect URLs in diagnostics and structured requests: missing=${missing}, custom=${custom}`, async () => {
      const credential = custom ? "private-account-credential" : secret
      const url = custom ? `https://example.test/new?account=${credential}` : `https://example.test/new/${credential}`
      const exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const http = yield* HttpClient.HttpClient
          return yield* http.execute(HttpClientRequest.get(url))
        }).pipe(
          Effect.provide(
            HttpRecorderInternal.recordingLayer("errors", {
              mode: "replay",
              redactor: HttpRecorderInternal.Redactor.make({ queryParameters: ["account"] }),
            }).pipe(
              Layer.provide(FetchHttpClient.layer),
              Layer.provide(
                HttpRecorderInternal.Cassette.memory(
                  missing
                    ? {}
                    : {
                        errors: [
                          {
                            transport: "http",
                            request: { method: "GET", url: "https://example.test/expected", headers: {}, body: "" },
                            response: { status: 200, headers: {}, body: "ok" },
                          },
                        ],
                      },
                ),
              ),
            ),
          ),
        ),
      )
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isSuccess(exit)) return
      expect(Cause.prettyErrors(exit.cause).join("\n")).not.toContain(credential)
      expect(JSON.stringify(exit.cause)).not.toContain(credential)
    })
  }
}

test("executor replay redacts client frames using the same rules as recording", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const cassette = yield* HttpRecorderInternal.Cassette.Service
      const executor = yield* HttpRecorderInternal.makeWebSocketExecutor({
        name: "frames",
        mode: "replay",
        cassette,
        live: { open: () => Effect.die("Replay must not open a live connection") },
        redactor: HttpRecorderInternal.Redactor.make({ jsonFields: ["account"] }),
      })
      const connection = yield* executor.open({ url: "wss://example.test/", headers: Headers.empty })
      yield* connection.sendText(JSON.stringify({ token: "private-token", account: "private-account", text: "hello" }))
      yield* connection.close
    }).pipe(
      Effect.scoped,
      Effect.provide(
        HttpRecorderInternal.Cassette.memory({
          frames: [
            {
              transport: "websocket",
              open: { url: "wss://example.test/", headers: {} },
              events: [
                {
                  direction: "client",
                  kind: "text",
                  body: '{"token":"[REDACTED]","account":"[REDACTED]","text":"hello"}',
                },
              ],
            },
          ],
        }),
      ),
    ),
  )
})

test("rejected concurrent socket runs do not consume the next interaction", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "http-recorder-replay-boundaries-"))
  try {
    await Bun.write(
      path.join(directory, "runs.json"),
      JSON.stringify({
        version: 1,
        interactions: ["first", "second"].map((body) => ({
          transport: "websocket",
          open: { url: "wss://example.test/", headers: {} },
          events: [{ direction: "client", kind: "text", body }],
        })),
      }),
    )
    await Effect.runPromise(
      Effect.gen(function* () {
        const socket = yield* Socket.Socket
        const write = yield* socket.writer
        const opened = yield* Deferred.make<void>()
        const first = yield* socket
          .runRaw(() => {}, { onOpen: Deferred.succeed(opened, undefined).pipe(Effect.asVoid) })
          .pipe(Effect.forkChild)
        yield* Deferred.await(opened)
        const rejected = yield* Effect.exit(socket.runRaw(() => {}))
        expect(Exit.isFailure(rejected)).toBe(true)
        if (Exit.isFailure(rejected)) expect(Cause.prettyErrors(rejected.cause).join("\n")).toContain("Concurrent runs")
        yield* write("first")
        yield* Fiber.join(first)
        yield* socket.runRaw(() => {}, { onOpen: write("second") })
      }).pipe(
        Effect.scoped,
        Effect.provide(
          HttpRecorderInternal.socketLayer("runs", { url: "wss://example.test/" }, { directory, mode: "replay" }).pipe(
            Layer.provide(
              Layer.succeed(
                Socket.Socket,
                Socket.make({
                  runRaw: () => Effect.die("Replay must not open a live connection"),
                  writer: Effect.die("Replay must not use the live writer"),
                }),
              ),
            ),
          ),
        ),
      ),
    )
  } finally {
    if (
      path.dirname(directory) !== path.resolve(tmpdir()) ||
      !path.basename(directory).startsWith("http-recorder-replay-boundaries-")
    )
      throw new Error("Unexpected fixture directory")
    await rm(directory, { recursive: true, force: true })
  }
})
