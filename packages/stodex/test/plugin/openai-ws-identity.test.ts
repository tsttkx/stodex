import { expect, test } from "bun:test"
import { OpenAIWebSocketPool } from "@/plugin/openai/ws-pool"

async function fixture() {
  const connections: Record<string, string>[] = []
  const messages: Record<string, string>[] = []
  const http: { headers: Record<string, string>; body: string }[] = []
  const server = Bun.serve<Record<string, string>>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, server) {
      const headers = Object.fromEntries(request.headers)
      if (request.headers.get("upgrade") === "websocket") {
        connections.push(headers)
        if (server.upgrade(request, { data: headers })) return undefined
        return new Response("Upgrade failed", { status: 400 })
      }
      http.push({ headers, body: await request.text() })
      return new Response("http")
    },
    websocket: {
      message(socket) {
        messages.push(socket.data)
        socket.send(JSON.stringify({ type: "response.completed", response: { id: "resp_identity" } }))
      },
    },
  })
  const fetch = OpenAIWebSocketPool.createWebSocketFetch({ connectTimeout: 1000, idleTimeout: 1000 })
  return {
    url: new URL("/v1/responses", server.url).href,
    connections,
    messages,
    http,
    fetch,
    async [Symbol.asyncDispose]() {
      fetch.close()
      await server.stop(true)
    },
  }
}

const body = JSON.stringify({ stream: true, input: "review" })

for (const header of ["authorization", "chatgpt-account-id", "openai-project"]) {
  test(`WebSocket reuse respects changed ${header}`, async () => {
    await using server = await fixture()
    for (const value of ["first", "second"]) {
      const response = await server.fetch(server.url, {
        method: "POST",
        headers: { "session-id": "session-identity", [header]: value },
        body,
      })
      expect(await response.text()).toContain("[DONE]")
    }
    expect(server.messages.map((headers) => headers[header])).toEqual(["first", "second"])
    expect(server.connections).toHaveLength(2)
  })
}

test("WebSocket reuse respects a changed response endpoint", async () => {
  await using first = await fixture()
  await using second = await fixture()
  for (const url of [first.url, second.url]) {
    const response = await first.fetch(url, { method: "POST", headers: { "session-id": "session-identity" }, body })
    expect(await response.text()).toContain("[DONE]")
  }
  expect(first.messages).toHaveLength(1)
  expect(second.messages).toHaveLength(1)
})

for (const init of [undefined, { method: "POST" }]) {
  test(`HTTP fallback strips internal title headers inherited from Request, init=${JSON.stringify(init)}`, async () => {
    await using server = await fixture()
    const request = new Request(server.url, {
      method: "POST",
      headers: { "session-id": "session-identity", [OpenAIWebSocketPool.TITLE_HEADER]: "true", "x-preserve": "value" },
      body,
    })
    expect(await (await server.fetch(request, init)).text()).toBe("http")
    expect(server.http[0]?.headers[OpenAIWebSocketPool.TITLE_HEADER]).toBeUndefined()
    expect(server.http[0]?.headers["x-preserve"]).toBe("value")
    expect(server.http[0]?.body).toBe(body)
    expect(server.connections).toHaveLength(0)
    expect(request.headers.get(OpenAIWebSocketPool.TITLE_HEADER)).toBe("true")
  })
}

test("unchanged handshake headers reuse the connection across casing, ordering and content-length changes", async () => {
  await using server = await fixture()
  const requests: HeadersInit[] = [
    { Authorization: "same", "Session-Id": "session-identity", "Content-Length": "1" },
    { "content-length": "2", "session-id": "session-identity", authorization: "same" },
  ]
  for (const headers of requests) {
    expect(await (await server.fetch(server.url, { method: "POST", headers, body })).text()).toContain("[DONE]")
  }
  expect(server.connections).toHaveLength(1)
  expect(server.messages).toHaveLength(2)
})

test("explicit RequestInit headers replace inherited Request headers during HTTP fallback", async () => {
  await using server = await fixture()
  const request = new Request(server.url, {
    method: "POST",
    headers: { [OpenAIWebSocketPool.TITLE_HEADER]: "true", "x-original": "remove" },
    body,
  })
  expect(await (await server.fetch(request, { headers: { "x-replacement": "keep" } })).text()).toBe("http")
  expect(server.http[0]?.headers[OpenAIWebSocketPool.TITLE_HEADER]).toBeUndefined()
  expect(server.http[0]?.headers["x-original"]).toBeUndefined()
  expect(server.http[0]?.headers["x-replacement"]).toBe("keep")
  expect(server.http[0]?.body).toBe(body)
})
