import { expect, test } from "bun:test"
import { Rpc } from "@/util/rpc"
import { createWorkerFetch, resolveTuiRequestTimeout } from "@/cli/cmd/tui"

test("worker fetch propagates cancellation to the server and preserves the worker", async () => {
  const worker = new Worker(new URL("../fixture/rpc-cancellation-worker.ts", import.meta.url))
  const client = Rpc.client<{
    fetch: (input: { url: string; method: string; headers: Record<string, string>; body?: string }) => Promise<{ status: number; headers: Record<string, string>; body: string }>
    cancelled: (_input: undefined) => boolean
  }>(worker)
  const started = Promise.withResolvers<void>()
  client.on("started", () => started.resolve())
  const controller = new AbortController()
  try {
    const fetcher = createWorkerFetch({ call: client.call } as Parameters<typeof createWorkerFetch>[0])
    const pending = fetcher("http://localhost/api/session/test/shell", { signal: controller.signal })
    await started.promise
    controller.abort(new Error("view closed"))
    await expect(pending).rejects.toThrow("view closed")
    expect(await client.call("cancelled", undefined)).toBe(true)
  } finally {
    worker.terminate()
  }
}, 10_000)

test("TUI reads remain bounded while model execution and manual compaction have no UI deadline", () => {
  expect(resolveTuiRequestTimeout(new Request("http://localhost/api/session/test/shell"))).toBe(60_000)
  expect(resolveTuiRequestTimeout(new Request("http://localhost/api/session/test/message"))).toBe(60_000)
  for (const route of ["/session/test/message", "/session/test/command", "/api/session/test/compact"]) {
    expect(resolveTuiRequestTimeout(new Request(`http://localhost${route}`, { method: "POST" }))).toBeUndefined()
  }
})
