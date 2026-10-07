import { expect, test } from "bun:test"
import { createComputed, createRoot, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import type { Message, Session, StodexClient } from "@stodex-ai/sdk/v2/client"
import { createServerSession } from "@/context/server-session"

test("selection-driven session sync does not subscribe to pagination or cache status", async () => {
  const requests: { sessionID: string; before?: string }[] = []
  const pending: Promise<void>[] = []
  const session = (id: string): Session => ({
    id,
    slug: id,
    projectID: "project",
    directory: "/repo",
    title: id,
    version: "1",
    time: { created: 1, updated: 1 },
  })
  const message = (sessionID: string, index: number): Message => ({
    id: `${sessionID}-message-${index}`,
    sessionID,
    role: "user",
    agent: "build",
    time: { created: index },
    model: { providerID: "provider", modelID: "model" },
  })
  const client = {
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ data: session(sessionID) }),
      messages: async (input: { sessionID: string; before?: string }) => {
        requests.push(input)
        return {
          data: (input.before ? [0] : [1, 2]).map((index) => ({ info: message(input.sessionID, index), parts: [] })),
          response: { headers: new Headers(input.before ? undefined : { "x-next-cursor": "older" }) },
        }
      },
    },
  } as unknown as StodexClient
  const cache = createServerSession(client)
  await cache.sync("child")
  const scope = createRoot((dispose) => {
    const [selection, setSelection] = createStore({ id: "child" })
    const observed = { runs: 0 }
    createComputed(() => {
      const id = selection.id
      observed.runs++
      cache.pin(id)
      pending.push(cache.sync(id, { force: true }))
      onCleanup(() => cache.unpin(id))
    })
    return { dispose, setSelection, observed }
  })
  try {
    await pending[0]
    expect(scope.observed.runs).toBe(1)
    expect(cache.history.more("child")).toBe(true)
    await cache.history.loadMore("child")
    expect(scope.observed.runs).toBe(1)
    expect(cache.history.more("child")).toBe(false)
    expect(cache.data.message.child).toHaveLength(3)
    expect(requests.filter((request) => !request.before)).toHaveLength(2)

    cache.set("session_status", "child", { type: "busy" })
    cache.set("permission", "child", [])
    expect(scope.observed.runs).toBe(1)

    // This assertion also proves the test uses Solid's browser reactivity.
    scope.setSelection("id", "second")
    await pending.at(-1)
    expect(scope.observed.runs).toBe(2)
    expect(cache.data.message.second).toHaveLength(2)
    expect(requests.filter((request) => request.sessionID === "second")).toHaveLength(1)
  } finally {
    scope.dispose()
    await Promise.allSettled(pending)
  }
})
