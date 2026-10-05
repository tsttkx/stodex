import { afterAll, beforeAll, beforeEach, expect, mock, spyOn, test } from "bun:test"
import type { APIEvent } from "@solidjs/start/server"
import { buildModelsResponse, buildOptionsResponse } from "../src/routes/zen/util/modelsHandler"

const originalFetch = globalThis.fetch
const requests: { url: string; signal: AbortSignal | null | undefined; headers: Headers }[] = []
let slow = false
const upstream = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () =>
    new Response(
      slow
        ? new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("fixture"))
            },
          })
        : "fixture",
      { headers: { "content-type": "application/octet-stream" } },
    ),
})
let proxies: { name: string; path: string; handler: (event: APIEvent) => Promise<Response> }[]
let download: typeof import("../src/routes/download/[channel]/[platform]").GET
let webhook: typeof import("../src/routes/honeycomb/webhook").POST

beforeAll(async () => {
  await mock.module("@opencode-ai/console-resource", () => ({
    Resource: {
      App: { stage: "production" },
      HoneycombWebhookSecret: { value: "fixture-secret" },
      DISCORD_INCIDENT_WEBHOOK_URL: { value: "https://fixture.invalid/hook" },
    },
  }))
  // These handlers use fixed public origins. Replace only the HTTP transport so
  // every test uses a real local response and cannot contact those services.
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        requests.push({
          url: input instanceof Request ? input.url : input.toString(),
          signal: init?.signal,
          headers: new Headers(init?.headers),
        })
        return originalFetch(`http://127.0.0.1:${upstream.port}`, init)
      },
      { preconnect: originalFetch.preconnect },
    ),
  )
  proxies = [
    { name: "docs root", path: "/docs", handler: (await import("../src/routes/docs/index")).GET },
    { name: "docs page", path: "/docs/intro?q=1", handler: (await import("../src/routes/docs/[...path]")).GET },
    { name: "share docs", path: "/s/shared?q=1", handler: (await import("../src/routes/s/[id]")).GET },
    { name: "enterprise", path: "/t/shared?q=1", handler: (await import("../src/routes/t/[...path]")).GET },
    { name: "stats", path: "/data/api/overview?q=1", handler: (await import("../src/lib/stats-proxy")).statsProxy },
  ]
  download = (await import("../src/routes/download/[channel]/[platform]")).GET
  webhook = (await import("../src/routes/honeycomb/webhook")).POST
})
beforeEach(() => {
  requests.length = 0
  slow = false
})
afterAll(async () => {
  mock.restore()
  await upstream.stop(true)
})

function event(path: string, signal?: AbortSignal, params: Record<string, string> = {}) {
  return {
    request: new Request(`https://console.test${path}`, {
      signal,
      headers: { authorization: "Bearer fixture", cookie: "oc_locale=en", "accept-language": "en" },
    }),
    params,
  } as Parameters<typeof download>[0]
}

test("all proxy paths propagate cancellation before starting an upstream request", async () => {
  for (const proxy of proxies) {
    await expect(proxy.handler(event(proxy.path, AbortSignal.abort()))).rejects.toThrow()
    expect(requests.at(-1)?.signal?.aborted).toBe(true)
  }
})

test("enterprise proxy preserves the path, query and authorization", async () => {
  const response = await proxies.find((proxy) => proxy.name === "enterprise")!.handler(event("/t/shared?q=1"))
  expect(await response.text()).toBe("fixture")
  expect(requests[0].url).toBe("https://enterprise.opencode.ai/t/shared?q=1")
  expect(requests[0].headers.get("authorization")).toBe("Bearer fixture")
})

test("active proxy responses stop reading when the caller aborts", async () => {
  slow = true
  for (const proxy of proxies) {
    const controller = new AbortController()
    const response = await proxy.handler(event(proxy.path, controller.signal))
    const reader = response.body!.getReader()
    expect((await reader.read()).value).toEqual(new TextEncoder().encode("fixture"))
    controller.abort()
    await expect(reader.read()).rejects.toThrow()
  }
})

test.each(["constructor", "__proto__", "toString", "unknown"])(
  "download rejects inherited or missing platform %s",
  async (platform) => {
    expect(
      (await download(event(`/download/stable/${platform}`, undefined, { channel: "stable", platform }))).status,
    ).toBe(404)
    expect(requests).toHaveLength(0)
  },
)
test.each(["unknown", "constructor", "STABLE"])("download rejects unconfigured channel %s", async (channel) => {
  expect(
    (
      await download(
        event(`/download/${channel}/windows-x64-nsis`, undefined, { channel, platform: "windows-x64-nsis" }),
      )
    ).status,
  ).toBe(404)
  expect(requests).toHaveLength(0)
})
test.each(["stable", "beta"])("download %s retains the asset and filename", async (channel) => {
  const response = await download(
    event(`/download/${channel}/windows-x64-nsis`, undefined, { channel, platform: "windows-x64-nsis" }),
  )
  expect(await response.text()).toBe("fixture")
  expect(response.headers.get("content-disposition")).toBe('attachment; filename="OpenCode Desktop Installer.exe"')
  expect(requests[0].url).toBe(
    `https://github.com/anomalyco/${channel === "stable" ? "opencode" : "opencode-beta"}/releases/latest/download/opencode-desktop-win-x64.exe`,
  )
})
test("aborted download cancels upstream fetch", async () => {
  await expect(
    download(
      event("/download/stable/windows-x64-nsis", AbortSignal.abort(), {
        channel: "stable",
        platform: "windows-x64-nsis",
      }),
    ),
  ).rejects.toThrow()
})

test("model list has the same browser origin policy as its preflight", async () => {
  const options = await buildOptionsResponse()
  const result = await buildModelsResponse(["visible", "alpha-hidden"])
  expect(result.headers.get("access-control-allow-origin")).toBe(options.headers.get("access-control-allow-origin"))
  expect(await result.json()).toMatchObject({ data: [{ id: "visible" }] })
})

test("invalid Honeycomb JSON returns 400 and makes no outbound request", async () => {
  const result = await webhook({
    request: new Request("https://console.test/honeycomb/webhook", {
      method: "POST",
      headers: { "X-Honeycomb-Webhook-Token": "fixture-secret" },
      body: "{",
    }),
  } as APIEvent)
  expect(result.status).toBe(400)
  expect(requests).toHaveLength(0)
})

test("Honeycomb rejects unauthenticated malformed JSON before parsing", async () => {
  const result = await webhook({
    request: new Request("https://console.test/honeycomb/webhook", { method: "POST", body: "{" }),
  } as APIEvent)
  expect(result.status).toBe(401)
  expect(requests).toHaveLength(0)
})
