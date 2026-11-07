import { expect, test } from "bun:test"
import { once } from "node:events"
import { createServer } from "node:http"
import { createStodexClient } from "@stodex-ai/sdk/v2/client"
import { connectWebSession, WebSessionConnectionError } from "./web-session-connect"

test("real HTTP handshake retries temporary failures and preserves the authenticated request", async () => {
  const server = await fixture((attempt) => (attempt < 3 ? 503 : 200))
  try {
    const result = await connectWebSession(server.client, "ses_recovery")
    expect(result.data).toEqual({ connection: null })
    expect(server.requests).toEqual(
      Array.from({ length: 3 }, () => ({
        path: "/web/session/ses_recovery/connect",
        method: "POST",
        auth: "Basic test-only",
      })),
    )
  } finally {
    await server.close()
  }
})

for (const status of [400, 401, 403, 404, 503])
  test(`HTTP ${status} has a bounded and explicit retry policy`, async () => {
    const server = await fixture(() => status)
    try {
      const result = connectWebSession(server.client, "ses_recovery")
      if (status === 404) expect((await result).response.status).toBe(404)
      if (status !== 404) {
        const error = await result.catch((error: unknown) => error)
        expect(error).toBeInstanceOf(WebSessionConnectionError)
        expect((error as WebSessionConnectionError).retryable).toBe(status === 503)
      }
      expect(server.requests).toHaveLength(status === 503 ? 3 : 1)
    } finally {
      await server.close()
    }
  })

async function fixture(status: (attempt: number) => number) {
  const requests: { path: string; method?: string; auth?: string }[] = []
  // Use HTTP bytes rather than the DOM preload's Response implementation.
  const server = createServer((request, response) => {
    response.setHeader("access-control-allow-origin", "*")
    response.setHeader("access-control-allow-headers", "authorization, content-type")
    response.setHeader("access-control-allow-methods", "POST, OPTIONS")
    if (request.method === "OPTIONS") {
      response.writeHead(204)
      response.end()
      return
    }
    requests.push({ path: request.url!, method: request.method, auth: request.headers.authorization })
    const code = status(requests.length)
    response.writeHead(code, { "content-type": "application/json" })
    response.end(JSON.stringify(code === 200 ? { connection: null } : { message: "Not available" }))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing test listener")
  return {
    requests,
    client: createStodexClient({
      baseUrl: `http://127.0.0.1:${address.port}`,
      headers: { Authorization: "Basic test-only" },
    }),
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  }
}
