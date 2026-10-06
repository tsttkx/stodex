import { describe, expect, test } from "bun:test"
import { createServer } from "node:http"
import { createStodexClient } from "@stodex-ai/sdk/v2/client"
import { branchWebSession, forkWebSession, parseWebSessionCopy } from "./web-session-copy"
import { ServerScope } from "./server-scope"

async function fixture(reply: (path: string, body: Record<string, unknown>, index: number) => Response) {
  const requests: { path: string; body: Record<string, unknown> }[] = []
  const server = createServer(async (incoming, outgoing) => {
    outgoing.setHeader("access-control-allow-origin", "*")
    outgoing.setHeader("access-control-allow-methods", "POST, PATCH, OPTIONS")
    outgoing.setHeader("access-control-allow-headers", "*")
    if (incoming.method === "OPTIONS") {
      outgoing.writeHead(204).end()
      return
    }
    const chunks: Uint8Array[] = []
    for await (const chunk of incoming) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString()
    const request = {
      path: new URL(incoming.url ?? "/", "http://localhost").pathname,
      body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
    }
    requests.push(request)
    const response = reply(request.path, request.body, requests.length)
    outgoing.writeHead(response.status, { "content-type": "application/json" }).end(await response.text())
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Test server did not expose a port")
  return {
    client: createStodexClient({ baseUrl: `http://127.0.0.1:${address.port}` }),
    requests,
    [Symbol.dispose]() {
      server.closeAllConnections()
      server.close()
    },
  }
}

describe("Web session copy uses CLI data boundaries", () => {
  test("parses only fork and branch, preserving the task/title text", () => {
    expect(parseWebSessionCopy(" /FoRk\nFix CaseSensitive.ts\nThen TEST ")).toEqual({
      name: "fork",
      arguments: "Fix CaseSensitive.ts\nThen TEST",
    })
    expect(parseWebSessionCopy("/branch Release Review")).toEqual({ name: "branch", arguments: "Release Review" })
    expect(parseWebSessionCopy("/fork")).toEqual({ name: "fork", arguments: "" })
    expect(parseWebSessionCopy("/forked x")).toBeUndefined()
    expect(parseWebSessionCopy("please /fork")).toBeUndefined()
  })

  test("fork retries preserve durable IDs and never invoke foreground branching", async () => {
    using server = await fixture((_path, body, index) =>
      index === 1
        ? Response.json({ message: "lost acknowledgement" }, { status: 503 })
        : Response.json({ data: { sessionID: body.id, title: "Background copy", directory: "D:/repo" } }),
    )
    await expect(
      forkWebSession(server.client, ServerScope.local, "ses_fork_source", "Fix CaseSensitive.ts"),
    ).rejects.toBeDefined()
    const result = await forkWebSession(server.client, ServerScope.local, "ses_fork_source", "Fix CaseSensitive.ts")
    expect(server.requests[0]?.body).toEqual(server.requests[1]?.body)
    expect(server.requests[0]?.body.id).toBe(result.sessionID)
    expect(server.requests[1]?.body).toMatchObject({
      prompt: "Fix CaseSensitive.ts",
      messageID: expect.stringMatching(/^msg_/),
    })
    await forkWebSession(server.client, ServerScope.local, "ses_fork_source", "Fix CaseSensitive.ts")
    expect(server.requests[2]?.body.id).not.toBe(result.sessionID)
    expect(server.requests.every((request) => request.path === "/api/agent-view/ses_fork_source/fork")).toBe(true)
  })

  test("fork without a task copies history without admitting an empty task", async () => {
    using server = await fixture((_path, body) =>
      Response.json({ data: { sessionID: body.id, title: "Copy", directory: "D:/repo" } }),
    )
    await forkWebSession(server.client, ServerScope.local, "ses_idle_copy", "  ")
    expect(server.requests[0]?.body).toEqual({ id: expect.stringMatching(/^ses_/) })
  })

  test.each([undefined, "Review branch"])(
    "branch copies the full conversation and applies the shared CLI title rule: %s",
    async (title) => {
      using server = await fixture((pathname, body) =>
        Response.json({
          id: "ses_front_copy",
          directory: "D:/repo",
          title: pathname.endsWith("/fork") ? "Original" : body.title,
        }),
      )
      const result = await branchWebSession(server.client, "ses_front_source", "Original", title)
      expect(server.requests.map((item) => item.path)).toEqual([
        "/session/ses_front_source/fork",
        "/session/ses_front_copy",
      ])
      expect(server.requests[0]?.body).toEqual({})
      expect(result.title).toBe(title ?? "Original (Branch)")
      expect(server.requests[1]?.body).toEqual({ title: title ?? "Original (Branch)" })
    },
  )
})
