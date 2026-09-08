import { expect, test } from "bun:test"
import { selectableRewindMessages } from "../src-ink/claude-rewind-panel"

test("Claude rewind boundary selects only user messages with visible text", () => {
  const selected = selectableRewindMessages([
    { info: { id: "u1", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: " first prompt " }] },
    { info: { id: "a1", role: "assistant", time: { created: 2 } }, parts: [{ type: "text", text: "answer" }] },
    { info: { id: "u2", role: "user", time: { created: 3 } }, parts: [{ type: "text", text: "   " }] },
  ] as never[])
  expect(selected).toEqual([{ id: "u1", preview: "first prompt", created: 1 }])
})
