import { describe, expect } from "bun:test"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { httpClient } from "@stodex-ai/core/effect/app-node-platform"
import { Cause, Effect, Exit, Layer } from "effect"
import { FetchHttpClient, HttpClient } from "effect/unstable/http"
import { Agent } from "../../src/agent/agent"
import { Truncate } from "@/tool/truncate"
import { WebFetchTool } from "../../src/tool/webfetch"
import { SessionID, MessageID } from "../../src/session/schema"
import { Tool } from "@/tool/tool"
import { testEffect } from "../lib/effect"

const it = testEffect(
  LayerNode.compile(LayerNode.group([httpClient, Truncate.node, Agent.node]), [
    [httpClient, FetchHttpClient.layer as Layer.Layer<HttpClient.HttpClient>],
  ]),
)

const ctx = {
  sessionID: SessionID.make("ses_test"),
  messageID: MessageID.make("msg_message"),
  callID: "",
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
}

const withFetch = <A, E, R>(
  fetch: (req: Request) => Response | Promise<Response>,
  fn: (url: URL) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => Bun.serve({ port: 0, fetch })),
    (server) => fn(server.url),
    (server) => Effect.sync(() => server.stop(true)),
  )

const exec = Effect.fn("WebFetchToolTest.exec")(function* (args: Tool.InferParameters<typeof WebFetchTool>) {
  const info = yield* WebFetchTool
  const tool = yield* info.init()
  return yield* tool.execute(args, ctx)
})

describe("tool.webfetch", () => {
  it.instance("decodes Chinese pages and removes navigation through the shared extractor", () =>
    withFetch(
      () => new Response(Buffer.concat([
        Buffer.from('<meta charset="gb2312"><nav>menu</nav><article><img src="/exam.png"><p>'),
        Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4]),
        Buffer.from('</p></article><footer>site footer</footer>'),
      ]), { headers: { "content-type": "text/html" } }),
      (url) => Effect.gen(function* () {
        const result = yield* exec({ url: url.href, format: "markdown" })
        expect(result.output).toContain("中文")
        expect(result.output).toContain(new URL("/exam.png", url).href)
        expect(result.output).not.toContain("menu")
        expect(result.output).not.toContain("site footer")
        const raw = yield* exec({ url: url.href, format: "html" })
        expect(raw.output).toContain("<nav>menu</nav>")
        expect(raw.output).toContain("<p>中文</p>")
      }),
    ),
  )

  for (const format of ["text", "markdown"] as const) {
    it.instance(`normalizes HTML media type casing for ${format}`, () =>
      withFetch(
        () =>
          new Response("<p>Hello <strong>world</strong></p><script>unwanted()</script>", {
            headers: { "content-type": "TEXT/HTML; charset=UTF-8" },
          }),
        (url) =>
          Effect.gen(function* () {
            const result = yield* exec({ url: url.href, format })
            expect(result.output).toBe(format === "text" ? "Hello world" : "Hello **world**")
          }),
      ),
    )
  }

  it.instance("accepts the exact response-size boundary and still bounds model output", () =>
    withFetch(
      () =>
        new Response("a".repeat(5 * 1024 * 1024), {
          headers: { "content-type": "text/plain" },
        }),
      (url) =>
        Effect.gen(function* () {
          const result = yield* exec({ url: url.href, format: "text" })
          expect(result.output).toStartWith("a".repeat(30_000))
          expect(result.output).toContain("WebFetch output truncated")
          expect(result.output.length).toBeLessThan(31_000)
        }),
    ),
  )

  it.instance("applies the timeout while receiving the response body", () =>
    withFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("partial body"))
            },
          }),
          { headers: { "content-type": "text/plain" } },
        ),
      (url) =>
        Effect.gen(function* () {
          const result = yield* exec({ url: url.href, format: "text", timeout: 0.1 }).pipe(
            Effect.timeoutOrElse({
              duration: "2 seconds",
              orElse: () => Effect.die(new Error("body deadline was not enforced")),
            }),
            Effect.exit,
          )
          expect(Exit.isFailure(result)).toBe(true)
          if (Exit.isFailure(result)) expect(String(Cause.squash(result.cause))).toContain("Request timed out")
        }),
    ),
  )

  it.instance("rejects an oversized chunked body before waiting for EOF", () =>
    withFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(5 * 1024 * 1024 + 1))
            },
          }),
          { headers: { "content-type": "application/octet-stream" } },
        ),
      (url) =>
        Effect.gen(function* () {
          const result = yield* exec({ url: url.href, format: "text" }).pipe(
            Effect.timeoutOrElse({
              duration: "2 seconds",
              orElse: () => Effect.die(new Error("body size was not bounded")),
            }),
            Effect.exit,
          )
          expect(Exit.isFailure(result)).toBe(true)
          if (Exit.isFailure(result)) expect(String(Cause.squash(result.cause))).toContain("Response too large")
        }),
    ),
  )

  it.instance("accepts an empty successful response", () =>
    withFetch(
      () => new Response(null, { status: 204 }),
      (url) =>
        Effect.gen(function* () {
          const result = yield* exec({ url: url.href, format: "text" })
          expect(result.output).toBe("")
        }),
    ),
  )

  it.instance("returns image responses as file attachments", () =>
    Effect.gen(function* () {
      const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
      yield* withFetch(
        () => new Response(bytes, { status: 200, headers: { "content-type": "IMAGE/PNG; charset=binary" } }),
        (url) =>
          Effect.gen(function* () {
            const result = yield* exec({ url: new URL("/image.png", url).toString(), format: "markdown" })
            expect(result.output).toBe("Image fetched successfully")
            expect(result.attachments).toBeDefined()
            expect(result.attachments?.length).toBe(1)
            expect(result.attachments?.[0].type).toBe("file")
            expect(result.attachments?.[0].mime).toBe("image/png")
            expect(result.attachments?.[0].url.startsWith("data:image/png;base64,")).toBe(true)
            expect(result.attachments?.[0]).not.toHaveProperty("id")
            expect(result.attachments?.[0]).not.toHaveProperty("sessionID")
            expect(result.attachments?.[0]).not.toHaveProperty("messageID")
          }),
      )
    }),
  )

  it.instance("keeps svg as text output", () =>
    withFetch(
      () =>
        new Response('<svg xmlns="http://www.w3.org/2000/svg"><text>hello</text></svg>', {
          status: 200,
          headers: { "content-type": "image/svg+xml; charset=UTF-8" },
        }),
      (url) =>
        Effect.gen(function* () {
          const result = yield* exec({ url: new URL("/image.svg", url).toString(), format: "html" })
          expect(result.output).toContain("<svg")
          expect(result.attachments).toBeUndefined()
        }),
    ),
  )

  it.instance("keeps text responses as text output", () =>
    withFetch(
      () =>
        new Response("hello from webfetch", {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
      (url) =>
        Effect.gen(function* () {
          const result = yield* exec({ url: new URL("/file.txt", url).toString(), format: "text" })
          expect(result.output).toBe("hello from webfetch")
          expect(result.attachments).toBeUndefined()
        }),
    ),
  )

  it.instance("extracts text from html without scripts or styles", () =>
    withFetch(
      () =>
        new Response(
          "<html><head><style>.hidden{}</style><script>alert('x')</script></head><body>Hello <b>world</b></body></html>",
          {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          },
        ),
      (url) =>
        Effect.gen(function* () {
          const result = yield* exec({ url: new URL("/page.html", url).toString(), format: "text" })
          expect(result.output).toBe("Hello world")
          expect(result.attachments).toBeUndefined()
        }),
    ),
  )
})
