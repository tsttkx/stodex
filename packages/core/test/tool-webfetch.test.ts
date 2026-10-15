import { describe, expect, test } from "bun:test"
import { Duration, Effect, Fiber, Layer, Schema } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { LayerNodePlatform } from "@stodex-ai/core/effect/app-node-platform"
import { PermissionV2 } from "@stodex-ai/core/permission"
import { SessionV2 } from "@stodex-ai/core/session"
import { ToolRegistry } from "@stodex-ai/core/tool/registry"
import { WebFetchTool } from "@stodex-ai/core/tool/webfetch"
import { ToolOutputStore } from "@stodex-ai/core/tool-output-store"
import { testEffect } from "./lib/effect"
import { toolIdentity, executeTool, settleTool, toolDefinitions } from "./lib/tool"

const sessionID = SessionV2.ID.make("ses_webfetch_test")
const requests: Array<{ readonly url: string; readonly headers: Record<string, string> }> = []
const assertions: PermissionV2.AssertInput[] = []
let declined = false
let respond = (_request: HttpClientRequest.HttpClientRequest) =>
  Effect.succeed(new Response("hello", { headers: { "content-type": "text/plain" } }))

const http = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.sync(() => requests.push({ url: request.url, headers: request.headers })).pipe(
      Effect.andThen(respond(request)),
      Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
    ),
  ),
)
const permission = Layer.succeed(
  PermissionV2.Service,
  PermissionV2.Service.of({
    assert: (input) => Effect.sync(() => assertions.push(input)).pipe(Effect.andThen(Effect.suspend(() =>
      declined ? Effect.fail(new PermissionV2.DeclinedError({})) : Effect.void))),
    ask: () => Effect.die("unused"),
    reply: () => Effect.die("unused"),
    get: () => Effect.die("unused"),
    forSession: () => Effect.die("unused"),
    list: () => Effect.die("unused"),
  }),
)
const toolLayer = (replacements: LayerNode.Replacements = []) =>
  AppNodeBuilder.build(LayerNode.group([ToolRegistry.node, ToolRegistry.toolsNode, WebFetchTool.node]), [
    [PermissionV2.node, permission],
    [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
    ...replacements,
  ])
const it = testEffect(toolLayer([[LayerNodePlatform.httpClient, http]]))

const reset = () => {
  declined = false
  requests.length = 0
  assertions.length = 0
  respond = () => Effect.succeed(new Response("hello", { headers: { "content-type": "text/plain" } }))
}

const call = (input: typeof WebFetchTool.Input.Type, id = "call-webfetch") => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name: "webfetch", input },
})

describe("WebFetchTool helpers", () => {
  test("defaults format and rejects invalid timeout controls", () => {
    const decode = Schema.decodeUnknownSync(WebFetchTool.Input)
    expect(decode({ url: "https://example.com" })).toEqual({ url: "https://example.com", format: "markdown" })
    expect(() => decode({ url: "https://example.com", timeout: 0 })).toThrow()
    expect(() => decode({ url: "https://example.com", timeout: WebFetchTool.MAX_TIMEOUT_SECONDS + 1 })).toThrow()
  })

  test("ports HTML text and markdown conversions without active content", () => {
    const html = "<h1>Hello</h1><script>bad()</script><p>world <strong>wide</strong></p><style>.bad {}</style>"
    expect(WebFetchTool.extractTextFromHTML(html)).toBe("Helloworld wide")
    expect(WebFetchTool.convertHTMLToMarkdown(html)).toBe("# Hello\n\nworld **wide**")
  })
})

describe("WebFetchTool registration", () => {
  it.effect("decodes legacy Chinese HTML before cleaning model output and preserves raw HTML", () =>
    Effect.gen(function* () {
      reset()
      const body = Buffer.concat([
        Buffer.from('<meta charset="gb2312"><nav>menu</nav><article><img src="/exam.png"><p>'),
        Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4]),
        Buffer.from('</p></article><footer>site footer</footer>'),
      ])
      respond = () => Effect.succeed(new Response(body, { headers: { "content-type": "text/html" } }))
      const registry = yield* ToolRegistry.Service
      const result = yield* settleTool(registry, call({ url: "https://example.com/exam", format: "markdown" }))
      expect(result.result).toEqual({ type: "text", value: "![](https://example.com/exam.png)\n\n中文" })
      expect(result.output?.structured).toMatchObject({ bytes: body.length, contentType: "text/html" })
      const raw = yield* executeTool(registry, call({ url: "https://example.com/exam", format: "html" }))
      expect(raw).toEqual({ type: "text", value: expect.stringContaining("<nav>menu</nav>") })
      expect(raw).toEqual({ type: "text", value: expect.stringContaining("<p>中文</p>") })
    }),
  )

  it.effect("upgrades HTTP to HTTPS and retains the original permission request", () =>
    Effect.gen(function* () {
      reset()
      const registry = yield* ToolRegistry.Service
      const url = "http://example.com/public"

      expect((yield* toolDefinitions(registry)).map((tool) => tool.name)).toEqual(["webfetch"])
      expect(yield* settleTool(registry, call({ url, format: "text", timeout: 4 }))).toEqual({
        result: { type: "text", value: "hello" },
        output: {
          structured: { url, bytes: 5, code: 200, contentType: "text/plain", format: "text", output: "hello" },
          content: [{ type: "text", text: "hello" }],
        },
      })
      expect(assertions).toMatchObject([
        { sessionID, action: "webfetch", resources: [url], save: ["*"], metadata: { url, format: "text", timeout: 4 } },
      ])
      expect(requests).toMatchObject([{ url: "https://example.com/public", headers: { accept: expect.stringContaining("text/plain;q=1.0") } }])
    }),
  )

  it.effect("retains the actual response bytes and status before converting HTML", () =>
    Effect.gen(function* () {
      reset()
      const html = "<h1>知乎</h1>"
      respond = () => Effect.succeed(new Response(html, { status: 206, headers: { "content-type": "text/html" } }))
      const registry = yield* ToolRegistry.Service
      const result = yield* settleTool(registry, call({ url: "https://example.com/partial", format: "markdown" }))
      expect(result.output?.structured).toMatchObject({ bytes: Buffer.byteLength(html), code: 206, output: "# 知乎" })
      expect(result.result).toEqual({ type: "text", value: "# 知乎" })
    }),
  )

  it.effect("accepts localhost URLs with the same requested-URL permission check", () =>
    Effect.gen(function* () {
      reset()
      const registry = yield* ToolRegistry.Service
      const url = "http://localhost/private"

      expect(yield* executeTool(registry, call({ url, format: "text" }))).toEqual({
        type: "text",
        value: "hello",
      })
      expect(assertions).toMatchObject([
        { sessionID, action: "webfetch", resources: [url], save: ["*"], metadata: { url, format: "text" } },
      ])
      expect(requests.map((request) => request.url)).toEqual(["https://localhost/private"])
    }),
  )

  it.effect("follows same-origin redirects while approving only the requested URL", () =>
    Effect.gen(function* () {
      reset()
      respond = (request) => Effect.succeed(request.url.endsWith("/redirect")
        ? new Response("", { status: 302, headers: { location: "/target" } })
        : new Response("redirected", { headers: { "content-type": "text/plain" } }))
      const registry = yield* ToolRegistry.Service
      const url = "https://example.com/redirect"
      expect(yield* executeTool(registry, call({ url, format: "text" }))).toEqual({ type: "text", value: "redirected" })
      expect(assertions).toMatchObject([{ action: "webfetch", resources: [url] }])
      expect(requests.map((request) => request.url)).toEqual([url, "https://example.com/target"])
    }),
  )

  for (const target of ["https://other.example.com/target", "https://example.com:8443/target", "http://example.com/target", "https://user:pass@example.com/target"]) {
    it.effect(`reports redirect without fetching ${target}`, () => Effect.gen(function* () {
      reset()
      respond = () => Effect.succeed(new Response("", { status: 302, headers: { location: target } }))
      const registry = yield* ToolRegistry.Service
      const settled = yield* settleTool(registry, call({ url: "https://example.com/redirect", format: "text" }))
      expect(settled.result).toEqual({ type: "text", value: expect.stringContaining(`Redirect URL: ${target}`) })
      expect(settled.output?.structured).toMatchObject({ code: 302, bytes: expect.any(Number) })
      expect(requests).toHaveLength(1)
      expect(assertions).toHaveLength(1)
    }))
  }

  it.effect("reuses cached content only after the current permission decision", () => Effect.gen(function* () {
    reset()
    const registry = yield* ToolRegistry.Service
    const input = { url: "https://example.com/cache", format: "text" as const }
    yield* executeTool(registry, call(input))
    yield* executeTool(registry, call(input, "cache-again"))
    expect(requests).toHaveLength(1)
    expect(assertions).toHaveLength(2)
    declined = true
    const denied = yield* executeTool(registry, call(input, "cache-denied"))
    expect(denied).toEqual({ type: "error", value: expect.stringContaining("STOP what you are doing and wait for the user") })
    expect(requests).toHaveLength(1)
    expect(assertions).toHaveLength(3)
  }))

  it.effect("rejects non-HTTP schemes before permission or transport", () =>
    Effect.gen(function* () {
      reset()
      const registry = yield* ToolRegistry.Service

      expect(yield* executeTool(registry, call({ url: "file:///etc/passwd", format: "text" }))).toEqual({
        type: "error",
        value: "Unable to fetch file:///etc/passwd: URL must use http:// or https://",
      })
      expect(assertions).toEqual([])
      expect(requests).toEqual([])
    }),
  )

  it.effect("rejects redirects to non-HTTP schemes without widening the permission request", () =>
    Effect.gen(function* () {
      reset()
      respond = () => Effect.succeed(new Response("", { status: 302, headers: { location: "file:///etc/passwd" } }))
      const registry = yield* ToolRegistry.Service
      const url = "https://example.com/redirect"

      expect(yield* executeTool(registry, call({ url, format: "text" }))).toEqual({
        type: "error",
        value: `Unable to fetch ${url}: URL must use http:// or https://`,
      })
      expect(assertions).toMatchObject([{ action: "webfetch", resources: [url] }])
      expect(requests.map((request) => request.url)).toEqual([url])
    }),
  )

  it.effect("converts HTML to requested markdown and text", () =>
    Effect.gen(function* () {
      reset()
      respond = () =>
        Effect.succeed(
          new Response("<h1>Hello</h1><p>world</p><script>bad()</script>", {
            headers: { "content-type": "Text/HTML; charset=utf-8" },
          }),
        )
      const registry = yield* ToolRegistry.Service

      expect(yield* executeTool(registry, call({ url: "https://1.1.1.1", format: "markdown" }))).toEqual({
        type: "text",
        value: "# Hello\n\nworld",
      })
      expect(yield* executeTool(registry, call({ url: "https://1.1.1.1", format: "text" }))).toEqual({
        type: "text",
        value: "Helloworld",
      })
    }),
  )

  it.effect("returns an error result when HTML-to-Markdown conversion throws", () =>
    Effect.gen(function* () {
      reset()
      respond = () =>
        Effect.succeed(
          new Response("<div>".repeat(10_000) + "content" + "</div>".repeat(10_000), {
            headers: { "content-type": "text/html" },
          }),
        )
      const registry = yield* ToolRegistry.Service
      const url = "https://1.1.1.1/deep-html"

      expect(yield* executeTool(registry, call({ url, format: "markdown" }))).toEqual({
        type: "error",
        value: expect.stringContaining(`Unable to fetch ${url}: `),
      })
    }),
  )

  it.effect("rejects declared and streamed oversized bodies", () =>
    Effect.gen(function* () {
      reset()
      const registry = yield* ToolRegistry.Service
      respond = () =>
        Effect.succeed(
          new Response("small", {
            headers: { "content-type": "text/plain", "content-length": String(WebFetchTool.MAX_RESPONSE_BYTES + 1) },
          }),
        )
      expect(yield* executeTool(registry, call({ url: "https://1.1.1.1/declared", format: "text" }))).toEqual({
        type: "error",
        value: `Unable to fetch https://1.1.1.1/declared: Response too large (exceeds ${WebFetchTool.MAX_RESPONSE_BYTES} byte limit)`,
      })

      respond = () =>
        Effect.succeed(
          new Response("x".repeat(WebFetchTool.MAX_RESPONSE_BYTES + 1), { headers: { "content-type": "text/plain" } }),
        )
      expect(yield* executeTool(registry, call({ url: "https://1.1.1.1/streamed", format: "text" }))).toEqual({
        type: "error",
        value: `Unable to fetch https://1.1.1.1/streamed: Response too large (exceeds ${WebFetchTool.MAX_RESPONSE_BYTES} byte limit)`,
      })
    }),
  )

  it.effect("keeps images and files unsupported until typed settlement can carry attachments", () =>
    Effect.gen(function* () {
      reset()
      const registry = yield* ToolRegistry.Service
      respond = () => Effect.succeed(new Response("png", { headers: { "content-type": "image/png" } }))
      expect(yield* executeTool(registry, call({ url: "https://1.1.1.1/image", format: "html" }))).toEqual({
        type: "error",
        value: "Unable to fetch https://1.1.1.1/image: Unsupported fetched image content type: image/png",
      })

      respond = () => Effect.succeed(new Response("pdf", { headers: { "content-type": "application/pdf" } }))
      expect(yield* executeTool(registry, call({ url: "https://1.1.1.1/file", format: "html" }))).toEqual({
        type: "error",
        value: "Unable to fetch https://1.1.1.1/file: Unsupported fetched file content type: application/pdf",
      })
    }),
  )

  it.effect("retries Cloudflare challenges with an honest user agent", () =>
    Effect.gen(function* () {
      reset()
      let count = 0
      respond = () =>
        Effect.succeed(
          ++count === 1
            ? new Response("challenge", { status: 403, headers: { "cf-mitigated": "challenge" } })
            : new Response("ok", { headers: { "content-type": "text/plain" } }),
        )
      const registry = yield* ToolRegistry.Service

      expect(yield* executeTool(registry, call({ url: "https://1.1.1.1", format: "text" }))).toEqual({
        type: "text",
        value: "ok",
      })
      expect(requests).toHaveLength(2)
      expect(requests[0]?.headers["user-agent"]).toContain("Mozilla/5.0")
      expect(requests[1]?.headers["user-agent"]).toBe("stodex")
    }),
  )

  it.effect("times out stalled requests", () =>
    Effect.gen(function* () {
      reset()
      respond = () => Effect.never
      const registry = yield* ToolRegistry.Service
      const fiber = yield* executeTool(
        registry,
        call({ url: "https://1.1.1.1/slow", format: "text", timeout: 1 }),
      ).pipe(Effect.forkChild)
      yield* TestClock.adjust(Duration.seconds(1))

      expect(yield* Fiber.join(fiber)).toEqual({ type: "error", value: "Unable to fetch https://1.1.1.1/slow: Request timed out" })
    }),
  )
})
