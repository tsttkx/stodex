import { expect, test } from "bun:test"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import { once } from "node:events"
import { webMetadataFetch } from "./web-metadata-fetch"

test("slow metadata leaves session mutations and other servers unblocked", async () => {
  const arrived = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const requests: string[] = []
  const server = await start(async (request, response) => {
    const pathname = request.url!
    requests.push(pathname)
    if (pathname === "/mcp") { arrived.resolve(); await release.promise }
    response.writeHead(200, { "Content-Type": "application/json" }).end("{}")
  })
  const other = await start((_, response) => { response.end("{}") })
  try {
    const first = webMetadataFetch(new Request(new URL("/mcp", server.url)))
    await arrived.promise
    const queued = webMetadataFetch(new Request(new URL("/command", server.url)))
    const resources = webMetadataFetch(new Request(new URL("/experimental/resource", server.url)))
    const mutation = await webMetadataFetch(new Request(new URL("/api/session/ses_test/model", server.url), { method: "POST" }))
    expect(mutation.ok).toBe(true)
    expect((await webMetadataFetch(new Request(new URL("/mcp", other.url)))).ok).toBe(true)
    expect(requests).toEqual(["/mcp", "/api/session/ses_test/model"])
    release.resolve()
    expect((await Promise.all([first, queued, resources])).every(response => response.ok)).toBe(true)
    expect(requests).toEqual(["/mcp", "/api/session/ses_test/model", "/command", "/experimental/resource"])
  } finally { release.resolve(); await server.stop(); await other.stop() }
})

test("queued cancellation returns immediately, sends nothing, and does not block later metadata", async () => {
  const arrived = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const requests: string[] = []
  const server = await start(async (request, response) => {
    const pathname = request.url!
    requests.push(pathname)
    if (pathname === "/mcp") { arrived.resolve(); await release.promise; response.writeHead(503).end(); return }
    response.writeHead(200, { "Content-Type": "application/json" }).end("{}")
  })
  try {
    const first = webMetadataFetch(new Request(new URL("/mcp", server.url)))
    await arrived.promise
    const abort = new AbortController()
    const cancelled = webMetadataFetch(new Request(new URL("/command", server.url), { signal: abort.signal }))
    abort.abort(new Error("cancelled queued metadata"))
    await expect(cancelled).rejects.toThrow("cancelled queued metadata")
    const next = webMetadataFetch(new Request(new URL("/experimental/resource", server.url)))
    expect(requests).toEqual(["/mcp"])
    release.resolve()
    expect((await first).status).toBe(503)
    expect((await next).ok).toBe(true)
    expect(requests).toEqual(["/mcp", "/experimental/resource"])
  } finally { release.resolve(); await server.stop() }
})

test("a bootstrap read burst reserves connections for prompts and event streams", async () => {
  const arrived = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const requests: string[] = []
  const server = await start(async (request, response) => {
    const pathname = request.url!
    requests.push(pathname)
    if (pathname.startsWith("/bootstrap/")) {
      if (requests.filter(path => path.startsWith("/bootstrap/")).length === 3) arrived.resolve()
      await release.promise
    }
    response.writeHead(200, { "Content-Type": "application/json" }).end("{}")
  })
  try {
    const burst = Array.from({ length: 12 }, (_, index) =>
      webMetadataFetch(new Request(new URL(`/bootstrap/${index}`, server.url))))
    await arrived.promise
    const [prompt, events] = await Promise.all([
      webMetadataFetch(new Request(new URL("/api/session/ses_test/prompt", server.url), { method: "POST" })),
      webMetadataFetch(new Request(new URL("/global/event", server.url))),
    ])
    expect(prompt.ok && events.ok).toBe(true)
    expect(requests.filter(path => path.startsWith("/bootstrap/"))).toHaveLength(3)
    release.resolve()
    expect((await Promise.all(burst)).every(response => response.ok)).toBe(true)
    expect(requests.filter(path => path.startsWith("/bootstrap/"))).toHaveLength(12)
  } finally { release.resolve(); await server.stop() }
})

test("cancelled active reads release capacity and queued reads can be cancelled without sending", async () => {
  const arrived = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const requests: string[] = []
  const server = await start(async (request, response) => {
    requests.push(request.url!)
    if (request.url!.startsWith("/held/")) {
      if (requests.length === 3) arrived.resolve()
      await release.promise
    }
    response.end("{}")
  })
  try {
    const active = new AbortController()
    const aborted = webMetadataFetch(new Request(new URL("/held/0", server.url), { signal: active.signal }))
    const held = [1, 2].map(index => webMetadataFetch(new Request(new URL(`/held/${index}`, server.url))))
    await arrived.promise
    const queued = new AbortController()
    const cancelled = webMetadataFetch(new Request(new URL("/cancelled", server.url), { signal: queued.signal }))
    queued.abort(new Error("cancelled queue"))
    await expect(cancelled).rejects.toThrow("cancelled queue")
    const next = webMetadataFetch(new Request(new URL("/next", server.url)))
    active.abort(new Error("cancelled active"))
    await expect(aborted).rejects.toThrow("cancelled active")
    expect((await next).ok).toBe(true)
    expect(requests).not.toContain("/cancelled")
    release.resolve()
    await Promise.all(held)
  } finally { release.resolve(); await server.stop() }
})

async function start(handle: (request: IncomingMessage, response: ServerResponse) => void) {
  const server = createServer((request, response) => {
    response.setHeader("Access-Control-Allow-Origin", "*")
    response.setHeader("Access-Control-Allow-Methods", "GET, POST")
    if (request.method === "OPTIONS") { response.end(); return }
    handle(request, response)
  }).listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing test server address")
  return {
    url: `http://127.0.0.1:${address.port}`,
    stop: () => new Promise<void>(resolve => {
      server.closeAllConnections()
      server.close(() => resolve())
    }),
  }
}
