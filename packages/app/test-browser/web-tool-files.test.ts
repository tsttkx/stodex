import { expect, test } from "bun:test"
import type { ToolPart } from "@stodex-ai/sdk/v2"
import { webToolFiles } from "../src/pages/session/timeline/web-tool-files"

const completed = (
  input: Record<string, unknown>,
  metadata: Record<string, unknown> = {},
  tool = "write",
): ToolPart => ({
  id: "part",
  callID: "call",
  sessionID: "session",
  messageID: "message",
  type: "tool",
  tool,
  state: { status: "completed", input, metadata, title: "Write", output: "File written", time: { start: 1, end: 2 } },
})

test("native write exposes the saved Markdown from path and structured result", () => {
  expect(
    webToolFiles(
      completed(
        { path: "资料.md", content: "# 资料" },
        {
          filePath: "资料.md",
          content: "# 资料",
          originalFile: null,
          structuredPatch: [],
          type: "create",
        },
      ),
    ),
  ).toMatchObject([{ file: "资料.md", after: "# 资料", counted: true, additions: 1, deletions: 0 }])
})

test("native overwrite preserves the before and after contents", () => {
  expect(
    webToolFiles(
      completed(
        { path: "资料.md", content: "new" },
        {
          filePath: "资料.md",
          content: "new",
          originalFile: "old",
          type: "update",
        },
      ),
    ),
  ).toMatchObject([{ file: "资料.md", before: "old", after: "new" }])
})

test.each(["path", "filePath"])("write accepts the %s input path without metadata", (key) => {
  expect(webToolFiles(completed({ [key]: "empty.md", content: "" }))).toMatchObject([{ file: "empty.md", after: "" }])
})

test("native edit accepts path and retains the edited text", () => {
  expect(webToolFiles(completed({ path: "note.md", oldString: "old", newString: "new" }, {}, "edit"))).toMatchObject([
    { file: "note.md", before: "old", after: "new" },
  ])
})

test("multi-file patch metadata remains authoritative", () => {
  expect(
    webToolFiles(
      completed(
        {},
        {
          files: [
            { file: "a.md", patch: "patch-a", additions: 1, deletions: 0 },
            { relativePath: "b.md", diff: "patch-b", additions: 2, deletions: 1 },
          ],
        },
        "apply_patch",
      ),
    ),
  ).toMatchObject([
    { file: "a.md", patch: "patch-a", counted: true },
    { file: "b.md", patch: "patch-b", counted: true },
  ])
})

test("failed writes do not appear as successful file edits", () => {
  const part = completed({ path: "failed.md" })
  expect(
    webToolFiles({
      ...part,
      state: { status: "error", input: part.state.input, error: "Denied", time: { start: 1, end: 2 } },
    }),
  ).toEqual([])
})
