import { expect, test } from "bun:test"
import type { ToolPart } from "@stodex-ai/sdk/v2"
import { resolvedWebTurnDiffs, webTurnDiffs } from "./web-turn-diffs"
import { applyPatch } from "diff"

test("native writes replay the recorded revisions without Git or a disk read", async () => {
  const name = "p02-color-sweep/color_sweep.cpp"
  const source = Array.from({ length: 57 }, (_, i) => "// source " + i + "\r\n").join("")
  const write = (originalFile: string | null, content: string): ToolPart => ({
    type: "tool", tool: "write", id: "write", callID: "c", sessionID: "s", messageID: "m",
    state: {
      status: "completed", title: "write", input: {}, output: "done", time: { start: 1, end: 2 },
      metadata: { resource: name, type: originalFile === null ? "create" : "update", originalFile, content },
    },
  })
  const edited = source.replace("// source 10\r\n", "int answer = 42;\r\n")
  const [created] = await resolvedWebTurnDiffs([write(null, source)])
  const [changed] = await resolvedWebTurnDiffs([write(source, edited)])
  expect(created).toMatchObject({ file: name, status: "added", additions: 57, deletions: 0 })
  expect(changed).toMatchObject({ file: name, status: "modified", additions: 1, deletions: 1 })
  expect(applyPatch("", created.patch!)).toBe(source)
  expect(applyPatch(source, changed.patch!)).toBe(edited)
  expect(webTurnDiffs([write(edited, edited)])).toEqual([])

  const turn = write(null, source)
  if (turn.state.status !== "completed") throw new Error("Expected recorded revisions")
  expect(webTurnDiffs([turn])[0]).toEqual(created)
  Object.assign(turn.state.metadata, { originalFile: source, content: edited, type: "update" })
  expect((await resolvedWebTurnDiffs([turn]))[0]).toEqual(changed)
  turn.state.metadata.originalFile = edited
  expect(webTurnDiffs([turn])).toEqual([])
  turn.state.metadata.type = "create"
  turn.state.metadata.resource = "renamed.cpp"
  expect((await resolvedWebTurnDiffs([turn]))[0]).toMatchObject({ status: "added", file: "renamed.cpp", additions: 0, deletions: 0 })
})

test("a pending historical rewrite cannot publish an older revision over a newer one", async () => {
  const originalFile = Array.from({ length: 1000 }, (_, i) => `old ${i}\r\n`).join("")
  const content = originalFile.replaceAll("old", "new")
  const metadata = { filePath: "history.md", originalFile, content, type: "update" }
  const part: ToolPart = {
    type: "tool", tool: "write", id: "write", callID: "c", sessionID: "s", messageID: "m",
    state: { status: "completed", title: "write", input: {}, output: "", time: { start: 1, end: 2 }, metadata },
  }
  expect(webTurnDiffs([part], { showPending: true })[0]?.pending).toBe(true)
  const first = resolvedWebTurnDiffs([part])
  metadata.content = originalFile + "tail"
  const [latest] = await resolvedWebTurnDiffs([part])
  await first
  expect(webTurnDiffs([part])[0]).toEqual(latest)
  expect(latest).toMatchObject({ additions: 1, deletions: 0 })
  expect(applyPatch(originalFile, latest!.patch!)).toBe(metadata.content)
})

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
