import { expect, test } from "bun:test"
import { batch, createComputed, createRoot } from "solid-js"
import { createStore } from "solid-js/store"
import type { Part, ToolPart } from "@stodex-ai/sdk/v2"
import { createRecordedFilePaths } from "@/utils/recorded-file-paths"

test("file references update per message without rescanning history during streaming", () => {
  const scope = createRoot((dispose) => {
    const messages = Array.from({ length: 200 }, (_, index) => ({ id: `history-${index}` }))
    const tool = (id: string): ToolPart => ({
      id,
      messageID: id,
      sessionID: "session",
      type: "tool",
      callID: id,
      tool: "read",
      state: {
        status: "completed",
        input: { filePath: `${id}.md` },
        title: id,
        output: "Read source",
        metadata: {},
        time: { start: 1, end: 2 },
      },
    })
    const [state, setState] = createStore({
      messages: [...messages, { id: "live" }],
      parts: {
        ...Object.fromEntries(messages.map((message) => [message.id, [tool(message.id)]])),
        live: [
          { id: "text", messageID: "live", sessionID: "session", type: "text", text: "Streaming" },
          { ...tool("pending"), state: { status: "pending", input: {}, raw: "" } },
        ],
      } as Record<string, Part[]>,
    })
    const reads = new Map<string, number>()
    const files = createRecordedFilePaths(
      () => state.messages,
      (id) => {
        reads.set(id, (reads.get(id) ?? 0) + 1)
        return state.parts[id] ?? []
      },
    )
    const observed = { updates: 0, paths: [] as string[] }
    createComputed(() => {
      observed.paths = files()
      observed.updates++
    })
    return { dispose, setState, reads, observed, tool }
  })
  try {
    expect(scope.observed.paths).toHaveLength(200)
    const before = scope.observed.updates
    batch(() => {
      scope.setState("parts", "live", 0, "text", "More streamed text")
      scope.setState("parts", "live", 1, "state", { status: "pending", input: {}, raw: "arguments" })
    })
    expect(scope.observed.updates).toBe(before)
    expect(scope.reads.get("history-0")).toBe(1)
    scope.setState("parts", "live", 1, scope.tool("new-file"))
    expect(scope.observed.paths.at(-1)).toBe("new-file.md")
    expect(scope.observed.updates - before).toBe(1)
    expect([...scope.reads].filter(([id, reads]) => id !== "live" && reads !== 1)).toEqual([])

    scope.setState("messages", (messages) => messages.filter((message) => message.id !== "history-0"))
    expect(scope.observed.paths).not.toContain("history-0.md")
    const removed = scope.observed.updates
    scope.setState("parts", "history-0", [scope.tool("removed-file")])
    expect(scope.observed.updates).toBe(removed)
    expect(scope.reads.get("history-0")).toBe(1)
  } finally {
    scope.dispose()
  }
})
