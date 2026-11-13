import { expect, test } from "bun:test"
import { createComputed, createRoot } from "solid-js"
import { createStodexClient, type Session } from "@stodex-ai/sdk/v2/client"
import { createServerSession } from "@/context/server-session"
import { createServer } from "node:http"
import { once } from "node:events"

test("native history refresh does not republish unchanged part orders and batches real order changes", async () => {
  const info: Session = {
    id: "session",
    slug: "history",
    title: "History",
    projectID: "project",
    directory: "/repo",
    version: "1",
    time: { created: 1, updated: 1 },
  }
  const state = { reverse: false }
  const messages = Array.from({ length: 120 }, (_, index) => ({
    id: `msg_${String(index + 1).padStart(4, "0")}`,
    type: "assistant",
    agent: "general",
    model: { providerID: "provider", id: "model" },
    time: { created: index + 2, completed: index + 3 },
    content: [
      { id: "first", type: "text", text: "First" },
      { id: "second", type: "text", text: "Second" },
    ],
  }))
  const server = createServer((request, response) => {
    const pathname = new URL(request.url!, "http://127.0.0.1").pathname
    response.setHeader("access-control-allow-origin", "*")
    response.setHeader("content-type", "application/json")
    const body =
      pathname === "/session/session"
        ? info
        : pathname === "/api/session/session/message"
          ? {
              data: [
                ...messages.map((message) => ({
                  ...message,
                  content: state.reverse ? message.content.toReversed() : message.content,
                })),
                { id: "msg_0000", type: "user", text: "Preserve history", time: { created: 1 } },
              ],
              cursor: {},
            }
          : pathname.startsWith("/api/")
            ? { data: [] }
            : pathname === "/session/status"
              ? {}
              : []
    response.end(JSON.stringify(body))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Test server has no TCP address")
  const scope = createRoot((dispose) => {
    const cache = createServerSession(createStodexClient({ baseUrl: `http://127.0.0.1:${address.port}` }), {
      v2: true,
      retry: (task) => task(),
    })
    cache.remember(info)
    const observed = { runs: 0 }
    createComputed(() => {
      observed.runs++
      for (const message of cache.data.message.session ?? [])
        cache
          .parts(message.id)
          .map((part) => part.id)
          .join(",")
    })
    return { cache, observed, dispose }
  })
  try {
    await scope.cache.sync("session")
    const before = scope.observed.runs
    await scope.cache.sync("session", { force: true })
    expect(scope.observed.runs).toBe(before)
    state.reverse = true
    await scope.cache.sync("session", { force: true })
    expect(scope.observed.runs - before).toBe(1)
    for (const message of messages)
      expect(scope.cache.parts(message.id).map((part) => (part.type === "text" ? part.text : ""))).toEqual([
        "Second",
        "First",
      ])
  } finally {
    scope.dispose()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
