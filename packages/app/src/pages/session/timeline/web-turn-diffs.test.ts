import { expect, test } from "bun:test"
import type { ToolPart } from "@stodex-ai/sdk/v2"
import { webTurnDiffs } from "./web-turn-diffs"

test("turn summaries retain repeated edits in order and ignore failed or unrelated tools", () => {
  const part: ToolPart = {
    id: "edit",
    sessionID: "s",
    messageID: "m",
    callID: "c",
    type: "tool",
    tool: "apply_patch",
    state: {
      status: "completed",
      input: {},
      output: "done",
      title: "edit",
      time: { start: 1, end: 2 },
      metadata: { files: [{ file: "src/a.ts", patch: "first patch", additions: 2, deletions: 1 }] },
    },
  }
  if (part.state.status !== "completed") throw new Error("Completed edit fixture required")
  const later: ToolPart = {
    ...part,
    id: "later",
    state: {
      ...part.state,
      status: "completed",
      metadata: {
        files: [
          { file: "src/a.ts", patch: "second patch", additions: 3, deletions: 2 },
          { file: "src/b.ts", patch: "new file", additions: 1, deletions: 0 },
        ],
      },
    },
  }
  const diffs = webTurnDiffs([
    part,
    later,
    { ...part, tool: "read" },
    { ...part, state: { status: "error", input: {}, error: "denied", time: { start: 3, end: 4 } } },
  ])
  expect(diffs).toHaveLength(2)
  expect(diffs[0]).toMatchObject({ file: "src/a.ts", additions: 5, deletions: 3 })
  expect(diffs[0].edits?.map((edit) => edit.patch)).toEqual(["first patch", "second patch"])
  expect(diffs[1].patch).toBe("new file")
})
