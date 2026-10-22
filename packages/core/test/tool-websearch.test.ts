import { beforeEach, describe, expect, test } from "bun:test"
import { Effect, Fiber, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { HttpClient, HttpClientResponse } from "effect/unstable/http"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { LayerNodePlatform } from "@stodex-ai/core/effect/app-node-platform"
import { PermissionV2 } from "@stodex-ai/core/permission"
import { SessionV2 } from "@stodex-ai/core/session"
import { ToolRegistry } from "@stodex-ai/core/tool/registry"
import { WebSearchTool } from "@stodex-ai/core/tool/websearch"
import { ToolOutputStore } from "@stodex-ai/core/tool-output-store"
import { testEffect } from "./lib/effect"
import { toolIdentity, executeTool, settleTool, toolDefinitions } from "./lib/tool"

const sessionID = SessionV2.ID.make("ses_websearch_test")
const payload = (text: string) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: { content: [{ type: "text", text }] },
  })
const results = (title: string) => JSON.stringify({ results: [{ title, url: "https://example.com/search" }] })
// Captured from Exa on 2026-10-21: HTTP 200, no isError, and no results field.
const rateLimited = JSON.stringify({
  result: {
    _meta: { "ai.exa/rateLimited": true },
    content: [{ type: "text", text: "You've hit Exa's free MCP rate limit. To continue using without limits, create your own Exa API key.\n\nFix: Create API key at https://dashboard.exa.ai/api-keys , and then update Exa MCP URL to this https://mcp.exa.ai/mcp?exaApiKey=YOUR_EXA_API_KEY" }],
  },
  jsonrpc: "2.0", id: 1,
})
const modelText = (query: string, title?: string) =>
  `Web search results for query: "${query}"\n\n${title ? `Links: ${JSON.stringify([{ title, url: "https://example.com/search" }])}` : "No links found."}\n\n\nREMINDER: You MUST include the sources above in your response to the user using markdown hyperlinks.`

describe("WebSearchTool provider selection", () => {
  test("rejects out-of-range numeric controls", () => {
    const decode = Schema.decodeUnknownSync(WebSearchTool.Input)
    expect(() => decode({ query: "x", numResults: 0 })).toThrow()
    expect(() => decode({ query: "x", numResults: WebSearchTool.MAX_NUM_RESULTS + 1 })).toThrow()
    expect(() => decode({ query: "x", contextMaxCharacters: WebSearchTool.MAX_CONTEXT_CHARACTERS + 1 })).toThrow()
  })
  test("selects a stable provider per session", () => {
    expect(WebSearchTool.selectProvider(sessionID)).toBe(WebSearchTool.selectProvider(sessionID))
  })

  test("supports an explicit operational override", () => {
    expect(WebSearchTool.selectProvider(sessionID, { enableExa: false, enableParallel: false }, "parallel")).toBe(
      "parallel",
    )
    expect(WebSearchTool.selectProvider(sessionID, { enableExa: false, enableParallel: false }, "exa")).toBe("exa")
  })

  test("prefers Parallel when both explicit flags are enabled", () => {
    expect(WebSearchTool.selectProvider(sessionID, { enableExa: true, enableParallel: true })).toBe("parallel")
  })

  test("prefers Exa when only its explicit flag is enabled", () => {
    expect(WebSearchTool.selectProvider(sessionID, { enableExa: true, enableParallel: false })).toBe("exa")
  })
})

describe("WebSearchTool MCP response parser", () => {
  test("recognizes Exa throttling in both JSON and SSE successful envelopes", async () => {
    for (const body of [rateLimited, `event: message\ndata: ${rateLimited}\n\n`]) {
      await expect(Effect.runPromise(WebSearchTool.parseResponse(body))).rejects.toThrow("Exa search service rate limit reached")
    }
    expect(await Effect.runPromise(WebSearchTool.parseResponse(JSON.stringify({
      result: { _meta: { "ai.exa/rateLimited": false }, content: [{ type: "text", text: results("OK") }] },
    })))).toBe(results("OK"))
  })
  test("keeps MCP service errors distinct from invalid search results", async () => {
    for (const response of [
      { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "quota exceeded" } },
      { jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: "quota exceeded" }] } },
    ]) {
      await expect(Effect.runPromise(WebSearchTool.parseResponse(JSON.stringify(response)))).rejects.toThrow("quota exceeded")
    }
  })

  test("uses structured MCP results and ignores non-text content", async () => {
    expect(await Effect.runPromise(WebSearchTool.parseResponse(JSON.stringify({
      result: { content: [{ type: "image", data: "ignored" }], structuredContent: { results: [] } },
    })))).toBe('{"results":[]}')
  })

  test("retains all text blocks instead of silently dropping later hits", async () => {
    expect(await Effect.runPromise(WebSearchTool.parseResponse(JSON.stringify({
      result: { content: [{ type: "text", text: "one" }, { type: "text", text: "two" }] },
    })))).toBe("one\ntwo")
  })

  test("an empty or progress-only response is not evidence of zero search results", async () => {
    for (const response of ["", 'data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n']) {
      await expect(Effect.runPromise(WebSearchTool.parseResponse(response))).rejects.toThrow("no completed result")
    }
  })
  test("parses a UTF-8 BOM before the first SSE data field", async () => {
    expect(await Effect.runPromise(WebSearchTool.parseResponse(`\uFEFFdata:${payload("search results")}\n\n`)))
      .toBe("search results")
  })

  test.each(["\n", "\r\n", "\r"])("parses standard SSE frames with line ending %#", async (newline) => {
    const frames = [
      ": keepalive", "retry:1000", "", "event:message",
      'data:{"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}', "",
      "event:message", 'data:{"jsonrpc":"2.0","id":1,',
      'data:"result":{"content":[{"type":"text","text":"search results"}]}}', "", "",
    ].join(newline)
    expect(await Effect.runPromise(WebSearchTool.parseResponse(frames))).toBe("search results")
  })

  test("ignores MCP progress notifications before the final SSE response", async () => {
    const body = `data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\ndata: ${payload("search results")}\n\n`
    expect(await Effect.runPromise(WebSearchTool.parseResponse(body))).toBe("search results")
  })
  test("parses plain JSON-RPC responses", async () => {
    expect(await Effect.runPromise(WebSearchTool.parseResponse(payload("search results")))).toBe("search results")
  })

  test("parses SSE JSON-RPC responses and ignores non-JSON frames", async () => {
    expect(
      await Effect.runPromise(
        WebSearchTool.parseResponse(`data: [DONE]\n\nevent: message\ndata: ${payload("search results")}\n\n`),
      ),
    ).toBe("search results")
  })
})

interface Request {
  readonly url: string
  readonly headers: Record<string, string>
  readonly body: unknown
}

const requests: Request[] = []
const assertions: PermissionV2.AssertInput[] = []
let responseBody = payload("search results")
let makeResponse = () => new Response(responseBody, { status: 200 })
let config: WebSearchTool.Config = { enableExa: false, enableParallel: false }

beforeEach(() => {
  responseBody = payload("search results")
  makeResponse = () => new Response(responseBody, { status: 200 })
})

const http = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.sync(() => {
      if (request.body._tag !== "Uint8Array") throw new Error(`Unexpected request body: ${request.body._tag}`)
      requests.push({
        url: request.url,
        headers: request.headers,
        body: JSON.parse(new TextDecoder().decode(request.body.body)),
      })
      return HttpClientResponse.fromWeb(request, makeResponse())
    }),
  ),
)
const permission = Layer.succeed(
  PermissionV2.Service,
  PermissionV2.Service.of({
    assert: (input) => Effect.sync(() => assertions.push(input)),
    ask: () => Effect.die("unused"),
    reply: () => Effect.die("unused"),
    get: () => Effect.die("unused"),
    forSession: () => Effect.die("unused"),
    list: () => Effect.die("unused"),
  }),
)
const websearchConfig = Layer.succeed(
  WebSearchTool.ConfigService,
  WebSearchTool.ConfigService.of({
    get provider() {
      return config.provider
    },
    get enableExa() {
      return config.enableExa
    },
    get enableParallel() {
      return config.enableParallel
    },
    get exaApiKey() {
      return config.exaApiKey
    },
    get parallelApiKey() {
      return config.parallelApiKey
    },
  }),
)
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([ToolRegistry.node, ToolRegistry.toolsNode, WebSearchTool.configNode, WebSearchTool.node]),
    [
      [PermissionV2.node, permission],
      [LayerNodePlatform.httpClient, http],
      [WebSearchTool.configNode, websearchConfig],
      [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
    ],
  ),
)

describe("WebSearchTool registration", () => {
  it.effect("shares one retry budget for HTTP 429 and Exa HTTP 200 throttling", () => Effect.gen(function* () {
    requests.length = 0
    assertions.length = 0
    config = { provider: "exa", enableExa: false, enableParallel: false }
    makeResponse = () => requests.length === 1
      ? new Response("limited", { status: 429, headers: { "retry-after": "5" } })
      : new Response(requests.length === 2 ? `data: ${rateLimited}\n\n` : payload(results("recovered")))
    const registry = yield* ToolRegistry.Service
    const fiber = yield* executeTool(registry, {
      sessionID, ...toolIdentity,
      call: { type: "tool-call", id: "throttle-recovery", name: "websearch", input: { query: "test" } },
    }).pipe(Effect.forkChild)
    yield* TestClock.adjust("4 seconds")
    expect(requests).toHaveLength(1)
    yield* TestClock.adjust("1 second")
    expect(requests).toHaveLength(2)
    yield* TestClock.adjust("2 seconds")
    expect(yield* Fiber.join(fiber)).toEqual({ type: "text", value: modelText("test", "recovered") })
    expect(requests).toHaveLength(3)
    expect(assertions).toHaveLength(1)
    expect(requests.every((request) => JSON.stringify(request.body) === JSON.stringify(requests[0]!.body))).toBe(true)
  }))

  it.effect("reports persistent service throttling after three attempts without exposing upstream text", () => Effect.gen(function* () {
    requests.length = 0
    config = { provider: "exa", enableExa: false, enableParallel: false, exaApiKey: "keep-private" }
    responseBody = rateLimited
    const registry = yield* ToolRegistry.Service
    const fiber = yield* executeTool(registry, {
      sessionID, ...toolIdentity,
      call: { type: "tool-call", id: "throttle-exhausted", name: "websearch", input: { query: "test" } },
    }).pipe(Effect.forkChild)
    yield* TestClock.adjust("10 seconds")
    const result = yield* Fiber.join(fiber)
    expect(requests).toHaveLength(3)
    expect(result.type).toBe("error")
    expect(result.value).toContain("Exa search service rate limit reached")
    expect(result.value).not.toContain("Invalid search results")
    expect(result.value).not.toContain("No links found")
    expect(result.value).not.toContain("keep-private")
    expect(result.value).not.toContain("YOUR_EXA_API_KEY")
  }))

  it.effect("cancels service-throttle backoff without another request", () => Effect.gen(function* () {
    requests.length = 0
    config = { provider: "exa", enableExa: false, enableParallel: false }
    responseBody = rateLimited
    const registry = yield* ToolRegistry.Service
    const fiber = yield* executeTool(registry, {
      sessionID, ...toolIdentity,
      call: { type: "tool-call", id: "throttle-cancel", name: "websearch", input: { query: "test" } },
    }).pipe(Effect.forkChild)
    yield* TestClock.adjust("500 millis")
    yield* Fiber.interrupt(fiber)
    yield* TestClock.adjust("1 hour")
    expect(requests).toHaveLength(1)
  }))

  it.effect("keeps the 25-second deadline across mixed service and HTTP throttling", () => Effect.gen(function* () {
    requests.length = 0
    config = { provider: "exa", enableExa: false, enableParallel: false }
    makeResponse = () => requests.length === 1 ? new Response(rateLimited)
      : new Response("limited", { status: 429, headers: { "retry-after": "600" } })
    const registry = yield* ToolRegistry.Service
    const fiber = yield* executeTool(registry, {
      sessionID, ...toolIdentity,
      call: { type: "tool-call", id: "throttle-deadline", name: "websearch", input: { query: "test" } },
    }).pipe(Effect.forkChild)
    yield* TestClock.adjust("25 seconds")
    expect((yield* Fiber.join(fiber)).value).toContain("request timed out")
    yield* TestClock.adjust("1 hour")
    expect(requests).toHaveLength(2)
  }))
  it.effect("settles an MCP SSE result after progress and multiline data", () => Effect.gen(function* () {
    config = { provider: "exa", enableExa: false, enableParallel: false }
    responseBody = 'data:{"jsonrpc":"2.0","method":"notifications/progress","params":{}}\r\n\r\n' +
      "event:message\r\ndata:" + JSON.stringify(JSON.parse(payload(results("SSE result"))), null, 2).split("\n").join("\r\ndata:") + "\r\n\r\n"
    const registry = yield* ToolRegistry.Service
    const result = yield* settleTool(registry, {
      sessionID, ...toolIdentity,
      call: { type: "tool-call", id: "sse-result", name: "websearch", input: { query: "SSE result" } },
    })
    expect(result.result).toEqual({ type: "text", value: modelText("SSE result", "SSE result") })
  }))

  for (const provider of ["exa", "parallel"] as const) {
    it.effect(`returns only titles and complete URLs from ${provider} long result excerpts`, () =>
      Effect.gen(function* () {
        config = { provider, enableExa: false, enableParallel: false }
        responseBody = payload(JSON.stringify({ search_id: "search-1", results: Array.from({ length: 10 }, (_, i) => ({
          title: `Result ${i}`, url: `https://example.com/${i}?source=search`,
          publish_date: "2026-09-20", excerpts: ["PRIVATE_PAGE_BODY ".repeat(500)],
        })) }))
        const registry = yield* ToolRegistry.Service
        const settled = yield* settleTool(registry, {
          sessionID, ...toolIdentity,
          call: { type: "tool-call", id: `links-${provider}`, name: "websearch", input: {
            query: "keyboard", numResults: 5, contextMaxCharacters: 8000,
          } },
        })
        expect(settled.result.type).toBe("text")
        expect(JSON.stringify(settled)).not.toContain("PRIVATE_PAGE_BODY")
        expect(JSON.stringify(settled)).not.toContain("publish_date")
        expect(settled.output?.structured).toMatchObject({
          provider, query: "keyboard", results: [{ tool_use_id: `links-${provider}`, content: Array.from({ length: 5 }, (_, i) => ({
            title: `Result ${i}`, url: `https://example.com/${i}?source=search`,
          })) }],
        })
        expect(String(settled.result.value).length).toBeLessThan(8000)
      }),
    )
  }

  it.effect("decodes Exa's labeled text without returning article text", () =>
    Effect.gen(function* () {
      config = { provider: "exa", enableExa: false, enableParallel: false }
      responseBody = payload("Title: First result\r\nURL: https://example.com/first\r\nPublished Date: 2026-09-20\r\nText: PAGE_BODY\r\n\r\nTitle: Second result\r\nAuthor: Example\r\nURL: https://example.com/second\r\nText: MORE_PAGE_BODY")
      const registry = yield* ToolRegistry.Service
      const settled = yield* settleTool(registry, {
        sessionID, ...toolIdentity,
        call: { type: "tool-call", id: "exa-text", name: "websearch", input: { query: "test" } },
      })
      expect(settled.output?.structured).toMatchObject({ results: [{ content: [
        { title: "First result", url: "https://example.com/first" },
        { title: "Second result", url: "https://example.com/second" },
      ] }] })
      expect(JSON.stringify(settled)).not.toContain("PAGE_BODY")
    }),
  )

  for (const limit of [undefined, 300, 1]) {
    it.effect(`honors the existing result and context budgets without cutting URLs: ${limit}`, () =>
      Effect.gen(function* () {
        config = { provider: "parallel", enableExa: false, enableParallel: false }
        responseBody = payload(JSON.stringify({ results: Array.from({ length: 10 }, (_, i) => ({
          title: `Result ${i}`, url: `https://example.com/${i}`,
        })) }))
        const registry = yield* ToolRegistry.Service
        const settled = yield* settleTool(registry, {
          sessionID, ...toolIdentity,
          call: { type: "tool-call", id: `budget-${limit}`, name: "websearch", input: {
            query: "test", contextMaxCharacters: limit,
          } },
        })
        if (limit === 1) {
          expect(settled.result.type).toBe("error")
          expect(String(settled.result.value)).toContain("too small")
          return
        }
        expect(settled.result.type).toBe("text")
        expect(String(settled.result.value).length).toBeLessThanOrEqual(limit ?? 10000)
        const links = JSON.parse(String(settled.result.value).split("Links: ")[1]!.split("\n")[0]!)
        expect(links).toHaveLength(limit ? 2 : 8)
        expect(links.every((hit: { url: string }) => /^https:\/\/example.com\/\d$/.test(hit.url))).toBe(true)
      }),
    )
  }

  for (const response of ["upstream failure", '{"results":[{"title":"missing URL"}]}', '{"error":"overloaded"}']) {
    it.effect(`rejects malformed search responses instead of treating them as page content: ${response}`, () =>
      Effect.gen(function* () {
        requests.length = 0
        config = { provider: "parallel", enableExa: false, enableParallel: false }
        responseBody = payload(response)
        const registry = yield* ToolRegistry.Service
        const result = yield* executeTool(registry, {
          sessionID, ...toolIdentity,
          call: { type: "tool-call", id: "malformed", name: "websearch", input: { query: "test" } },
        })
        expect(result.type).toBe("error")
        expect(String(result.value)).toContain("Invalid search results")
        expect(String(result.value)).toContain("parallel")
        expect(requests).toHaveLength(1)
      }),
    )
  }

  it.effect("handles a valid empty search result list", () =>
    Effect.gen(function* () {
      config = { provider: "parallel", enableExa: false, enableParallel: false }
      responseBody = payload('{"results":[]}')
      const registry = yield* ToolRegistry.Service
      expect(yield* executeTool(registry, {
        sessionID, ...toolIdentity,
        call: { type: "tool-call", id: "empty-list", name: "websearch", input: { query: "test" } },
      })).toEqual({ type: "text", value: modelText("test") })
    }),
  )

  it.effect("registers websearch, asserts query permission, and calls Exa", () =>
    Effect.gen(function* () {
      requests.length = 0
      assertions.length = 0
      responseBody = payload(results("exa results"))
      config = { provider: "exa", enableExa: false, enableParallel: false }
      const registry = yield* ToolRegistry.Service

      expect((yield* toolDefinitions(registry)).map((tool) => tool.name)).toEqual(["websearch"])
      expect(
        yield* executeTool(registry, {
          sessionID,
          ...toolIdentity,
          call: {
            type: "tool-call",
            id: "call-exa",
            name: "websearch",
            input: {
              query: "effect typescript",
              numResults: 3,
              livecrawl: "preferred",
              type: "fast",
              contextMaxCharacters: 2500,
            },
          },
        }),
      ).toEqual({ type: "text", value: modelText("effect typescript", "exa results") })
      expect(assertions).toMatchObject([
        {
          sessionID,
          action: "websearch",
          resources: ["effect typescript"],
          save: ["*"],
          metadata: {
            query: "effect typescript",
            numResults: 3,
            livecrawl: "preferred",
            type: "fast",
            contextMaxCharacters: 2500,
            provider: "exa",
          },
        },
      ])
      expect(requests).toEqual([
        {
          url: WebSearchTool.EXA_URL,
          headers: expect.any(Object),
          body: {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "web_search_exa",
              arguments: {
                query: "effect typescript",
                type: "fast",
                numResults: 3,
                livecrawl: "preferred",
                contextMaxCharacters: 2500,
              },
            },
          },
        },
      ])
    }),
  )

  it.effect("calls Parallel with session ID and keeps bearer credentials out of output", () =>
    Effect.gen(function* () {
      requests.length = 0
      assertions.length = 0
      responseBody = payload(results("parallel results"))
      config = { provider: "parallel", enableExa: false, enableParallel: false, parallelApiKey: "parallel-secret" }
      const registry = yield* ToolRegistry.Service

      const settled = yield* settleTool(registry, {
        sessionID,
        ...toolIdentity,
        call: { type: "tool-call", id: "call-parallel", name: "websearch", input: { query: "effect layers" } },
      })

      expect(requests[0]).toMatchObject({
        url: WebSearchTool.PARALLEL_URL,
        headers: { authorization: "Bearer parallel-secret" },
        body: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "web_search",
            arguments: { objective: "effect layers", search_queries: ["effect layers"], session_id: sessionID },
          },
        },
      })
      expect(requests[0]?.body).not.toHaveProperty("params.arguments.model_name")
      expect(settled).toEqual({
        result: { type: "text", value: modelText("effect layers", "parallel results") },
        output: {
          structured: {
            provider: "parallel", query: "effect layers", text: modelText("effect layers", "parallel results"),
            results: [{ tool_use_id: "call-parallel", content: [{ title: "parallel results", url: "https://example.com/search" }] }],
          },
          content: [{ type: "text", text: modelText("effect layers", "parallel results") }],
        },
      })
      expect(JSON.stringify(settled)).not.toContain("parallel-secret")
    }),
  )

  it.effect("keeps an Exa credential in the transport URL and out of model output", () =>
    Effect.gen(function* () {
      requests.length = 0
      assertions.length = 0
      responseBody = payload(results("credentialed exa results"))
      config = { provider: "exa", enableExa: false, enableParallel: false, exaApiKey: "exa secret" }
      const registry = yield* ToolRegistry.Service

      const settled = yield* settleTool(registry, {
        sessionID,
        ...toolIdentity,
        call: { type: "tool-call", id: "call-exa-key", name: "websearch", input: { query: "effect schema" } },
      })

      expect(requests[0]?.url).toBe(`${WebSearchTool.EXA_URL}?exaApiKey=exa+secret`)
      expect(JSON.stringify(settled)).not.toContain("exa secret")
    }),
  )

  it.effect("returns explicit no-results as concise model text", () =>
    Effect.gen(function* () {
      requests.length = 0
      assertions.length = 0
      responseBody = payload('{"results":[]}')
      config = { provider: "exa", enableExa: false, enableParallel: false }
      const registry = yield* ToolRegistry.Service

      expect(
        yield* executeTool(registry, {
          sessionID,
          ...toolIdentity,
          call: { type: "tool-call", id: "call-empty", name: "websearch", input: { query: "nothing" } },
        }),
      ).toEqual({ type: "text", value: modelText("nothing") })
    }),
  )

  it.effect("rejects oversized MCP response bodies", () =>
    Effect.gen(function* () {
      requests.length = 0
      assertions.length = 0
      let chunksRead = 0
      let cancelled = false
      makeResponse = () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              chunksRead++
              if (chunksRead === 10) throw new Error("response was not stopped at the byte limit")
              controller.enqueue(new Uint8Array(64 * 1024))
            },
            cancel() {
              cancelled = true
            },
          }),
          { status: 200 },
        )
      config = { provider: "exa", enableExa: false, enableParallel: false }
      const registry = yield* ToolRegistry.Service

      expect(
        yield* executeTool(registry, {
          sessionID,
          ...toolIdentity,
          call: { type: "tool-call", id: "call-large-response", name: "websearch", input: { query: "too much" } },
        }),
      ).toEqual({ type: "error", value: "Unable to search the web for too much: web_search_exa response exceeded 262144 bytes" })
      expect(chunksRead).toBeLessThan(10)
      expect(cancelled).toBe(true)
    }),
  )
})
