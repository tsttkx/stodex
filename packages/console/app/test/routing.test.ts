import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test"
import { sqlite, database, reset } from "../../core/test/fixture/zen-routing"
import type { ZenData } from "@opencode-ai/console-core/model.js"
import { Anthropic } from "../../../workflow-engine/node_modules/@anthropic-ai/sdk/index.js"
let configuration = ""
let handler: typeof import("../src/routes/zen/util/handler").handler
const requests: { path: string; authorization: string | null }[] = []
const received: { headers: Headers; body: unknown }[] = []
const failing = new Set<string>()
let streamBody: string | undefined
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname.split("/")[1]
    requests.push({ path, authorization: request.headers.get("authorization") })
    received.push({ headers: request.headers, body: await request.json() })
    if (streamBody !== undefined) {
      const bytes = new TextEncoder().encode(streamBody)
      return new Response(
        new ReadableStream({
          start(controller) {
            for (let offset = 0; offset < bytes.length; offset += 7) controller.enqueue(bytes.slice(offset, offset + 7))
            controller.close()
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    }
    return Response.json({ id: "fixture", choices: [] }, { status: failing.has(path) ? 502 : 200 })
  },
})

beforeAll(async () => {
  await mock.module("@opencode-ai/console-resource", () => ({
    Resource: {
      App: { stage: "production" },
      Database: { host: "unused.invalid", username: "fixture", password: "fixture" },
      ZEN_LITE_PRICE: {},
      ZEN_LIMITS: {
        value: JSON.stringify({
          free: { dailyRequests: 1000, dailyRequestsFallback: 1000, promoTokens: 1000, checkHeaders: {} },
          lite: { rollingLimit: 1000, rollingWindow: 5, weeklyLimit: 1000, monthlyLimit: 1000 },
          black: Object.fromEntries(
            ["20", "100", "200"].map((plan) => [plan, { fixedLimit: 1000, rollingLimit: 1000, rollingWindow: 5 }]),
          ),
        }),
      },
      ...Object.fromEntries(
        Array.from({ length: 30 }, (_, index) => [
          `ZEN_MODELS${index + 1}`,
          {
            get value() {
              return index === 0 ? configuration : ""
            },
          },
        ]),
      ),
    },
  }))
  await mock.module("drizzle-orm/planetscale-serverless", () => ({ drizzle: () => database }))
  await mock.module("../src/routes/zen/util/redis", () => ({
    buildRateLimitKey: () => "fixture",
    getRedis: () => ({
      mget: async () => [0, 0],
      pipeline: () => ({ incr() {}, expire() {}, exec: async () => [] }),
    }),
  }))
  handler = (await import("../src/routes/zen/util/handler")).handler
})

beforeEach(() => {
  requests.length = 0
  received.length = 0
  failing.clear()
  streamBody = undefined
  reset()
})
afterAll(async () => {
  await server.stop(true)
  sqlite.close()
  mock.restore()
})

function configure(
  keys: Record<string, string | Record<string, string>>,
  providers: { id: string; weight?: number; priority?: number }[],
  options: { fallbackProvider?: string; stickyProvider?: "strict" | "prefer"; byokProvider?: "openai" } = {},
  providerOptions: { format?: ZenData.Format; payloadModifier?: Record<string, unknown> } = {},
) {
  configuration = JSON.stringify({
    zenModels: {
      fixture: {
        name: "Fixture",
        cost: { input: 0, output: 0 },
        allowAnonymous: true,
        ...options,
        providers: providers.map((provider) => ({ ...provider, model: "fixture" })),
      },
    },
    liteModels: {},
    providers: Object.fromEntries(
      Object.entries(keys).map(([id, apiKey]) => [
        id,
        { api: `http://127.0.0.1:${server.port}/${id}`, apiKey, format: "oa-compat", ...providerOptions },
      ]),
    ),
  })
}

function request(
  session = "0000",
  apiKey?: string,
  options: { headers?: Record<string, string>; format?: ZenData.Format; model?: string; stream?: boolean } = {},
) {
  return handler(
    {
      request: new Request("http://localhost/zen/v1/chat/completions", {
        method: "POST",
        headers: { "x-opencode-session": session, ...options.headers },
        body: JSON.stringify({ model: "fixture", stream: options.stream }),
      }),
    } as Parameters<typeof handler>[0],
    {
      format: options.format ?? "oa-compat",
      modelList: "full",
      parseApiKey: () => apiKey,
      parseModel: () => options.model ?? "fixture",
      parseVariant: () => undefined,
      parseIsStream: () => options.stream ?? false,
    },
  )
}

test("HTTP streaming conversion flushes the completed response at EOF with UTF-8 and CRLF", async () => {
  configure({ first: "key" }, [{ id: "first" }])
  streamBody =
    ': keepalive\r\n\r\ndata:{"id":"wire","model":"fixture","choices":[{"index":0,"delta":{"role":"assistant","content":"你好 🌏"},"finish_reason":null}]}\r\n\r\ndata:{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\r\n\r\n'
  const response = await request("0000", undefined, { format: "anthropic", stream: true })
  expect(response.status).toBe(200)
  const client = new Anthropic({ apiKey: "fixture", fetch: async () => response })
  const result = await client.messages.stream({ model: "fixture", messages: [], max_tokens: 100 }).finalMessage()
  expect(result.content.map((part) => (part.type === "text" ? part.text : undefined))).toEqual(["你好 🌏"])
  expect(result.stop_reason).toBe("end_turn")
})

test("same-format HTTP streaming preserves original bytes and comments", async () => {
  configure({ first: "key" }, [{ id: "first" }])
  streamBody =
    ': ping\r\n\r\ndata:{"id":"wire","choices":[{"index":0,"delta":{"content":"你好"},"finish_reason":"stop"}]}\r\n\r\ndata: [DONE]\r\n\r\n'
  const response = await request("0000", undefined, { stream: true })
  expect(await response.text()).toBe(streamBody)
})

test("HTTP conversion reports a prematurely closed upstream stream as an error", async () => {
  configure({ first: "key" }, [{ id: "first" }])
  streamBody = 'data: {"id":"wire","choices":[{"index":0,"delta":{"content":"Partial"},"finish_reason":null}]}\n\n'
  const response = await request("0000", undefined, { format: "anthropic", stream: true })
  const client = new Anthropic({ apiKey: "fixture", fetch: async () => response })
  await expect(
    client.messages.stream({ model: "fixture", messages: [], max_tokens: 100 }).finalMessage(),
  ).rejects.toThrow("before a completion event")
})

test("routes a provider containing a single named key", async () => {
  configure({ first: { one: "key-one" } }, [{ id: "first" }])
  expect((await request()).status).toBe(200)
  expect(requests).toEqual([{ path: "first", authorization: "Bearer key-one" }])
})

test("uses the workspace key with a composite BYOK provider", async () => {
  configure({ openai: { one: "shared-key" } }, [{ id: "openai" }], { byokProvider: "openai" })
  sqlite.exec("INSERT INTO workspace (id, region) VALUES ('wrk_one', '[\"us\"]')")
  sqlite.exec("INSERT INTO billing (id, workspace_id, balance) VALUES ('bil_one', 'wrk_one', 0)")
  sqlite.exec("INSERT INTO user (id, workspace_id, role) VALUES ('usr_one', 'wrk_one', 'member')")
  sqlite.exec(
    "INSERT INTO `key` (id, workspace_id, user_id, `key`) VALUES ('key_one', 'wrk_one', 'usr_one', 'sk-fixture')",
  )
  sqlite.exec(
    "INSERT INTO provider (id, workspace_id, provider, credentials) VALUES ('prv_one', 'wrk_one', 'openai', 'workspace-key')",
  )
  expect((await request("0000", "sk-fixture")).status).toBe(200)
  expect(requests).toEqual([{ path: "openai", authorization: "Bearer workspace-key" }])
})

test("falls back to a named-key provider and stops after its response", async () => {
  configure(
    { first: "first-key", fallback: { one: "fallback-key" } },
    [{ id: "first" }, { id: "fallback", weight: 0 }],
    { fallbackProvider: "fallback" },
  )
  failing.add("first")
  failing.add("fallback")
  expect((await request()).status).toBe(502)
  expect(requests).toEqual([
    { path: "first", authorization: "Bearer first-key" },
    { path: "fallback", authorization: "Bearer fallback-key" },
  ])
})

test("retains an existing sticky route when ordinary weighted selection is empty", async () => {
  configure({ first: "first-key" }, [{ id: "first", weight: 0 }], { stickyProvider: "strict" })
  sqlite.exec("INSERT INTO model_sticky_provider (id, provider_id) VALUES ('fixture/0000', 'first')")
  expect((await request()).status).toBe(200)
  expect(requests).toHaveLength(1)
})

test("large integer weights do not allocate arrays proportional to their value", async () => {
  configure({ first: "first-key" }, [{ id: "first", weight: 2 ** 32 }])
  expect((await request()).status).toBe(200)
  expect(requests).toHaveLength(1)
})

test("preserves the existing weighted routing for integer weights", async () => {
  configure({ first: "first-key", second: "second-key" }, [
    { id: "first", weight: 3 },
    { id: "second", weight: 2 },
  ])
  for (const session of ["0000", "0001", "0002", "0003", "0004"]) expect((await request(session)).status).toBe(200)
  expect(requests.map((request) => request.path)).toEqual(["first", "second", "second", "first", "first"])
})

test("reports unavailable providers without attempting an upstream request", async () => {
  configure({ first: "first-key" }, [{ id: "first", weight: 0 }])
  const response = await request()
  expect(response.status).toBe(401)
  expect(await response.json()).toMatchObject({ error: { type: "ModelError" } })
  expect(requests).toEqual([])
})

test.each(["anthropic", "google", "oa-compat", "openai"] as const)(
  "%s forwards only the selected provider credential",
  async (format) => {
    configure({ first: "provider-key" }, [{ id: "first" }], {}, { format })
    const response = await request("0000", undefined, {
      format,
      headers: {
        authorization: "Bearer caller-key",
        "x-api-key": "caller-anthropic-key",
        "x-goog-api-key": "caller-google-key",
        cookie: "session=private-cookie",
        "proxy-authorization": "Basic private-proxy",
        "x-safe-header": "preserved",
      },
    })
    expect(response.status).toBe(200)
    const headers = received[0].headers
    expect(headers.get("x-safe-header")).toBe("preserved")
    expect(headers.get("cookie")).toBeNull()
    expect(headers.get("proxy-authorization")).toBeNull()
    expect(headers.get("authorization")).toBe(
      format === "oa-compat" || format === "openai" ? "Bearer provider-key" : null,
    )
    expect(headers.get("x-api-key")).toBe(format === "anthropic" ? "provider-key" : null)
    expect(headers.get("x-goog-api-key")).toBe(format === "google" ? "provider-key" : null)
  },
)

test("preserves JSON null values in provider payload modifiers", async () => {
  configure(
    { first: "key" },
    [{ id: "first" }],
    {},
    { payloadModifier: { stop: null, metadata: { optional: null }, values: [null, 1] } },
  )
  expect((await request()).status).toBe(200)
  expect(received[0].body).toMatchObject({ stop: null, metadata: { optional: null }, values: [null, 1] })
})

test.each(["constructor", "__proto__", "toString"])("rejects unconfigured model %s as a model error", async (model) => {
  configure({ first: "key" }, [{ id: "first" }])
  const response = await request("0000", undefined, { model })
  expect(response.status).toBe(401)
  expect(await response.json()).toMatchObject({ error: { type: "ModelError" } })
  expect(requests).toEqual([])
})
