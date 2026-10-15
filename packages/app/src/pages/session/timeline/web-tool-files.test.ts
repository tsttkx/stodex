import { expect, test } from "bun:test"
import type { ToolPart } from "@stodex-ai/sdk/v2"
import { webToolFileKey, webToolFiles, webToolAttachments } from "./web-tool-files"

test("Windows absolute, relative, slash and case variants identify one file", () => {
  const paths = ["D:/ts5/.tmp/demo.md", "d:\\TS5\\.tmp\\demo.md", ".tmp/demo.md", "./.tmp/x/../demo.md"]
  expect(new Set(paths.map((path) => webToolFileKey(path, "D:\\ts5"))).size).toBe(1)
  expect(webToolFileKey(".tmp/demo.md", "D:/ts5")).not.toBe(webToolFileKey(".tmp/demo.md", "D:/ts6"))
  expect(webToolFileKey("A.md", "/project")).not.toBe(webToolFileKey("a.md", "/project"))
  expect(webToolFileKey("\\\\server\\share\\project\\a.md", "\\\\server\\share\\project")).toBe(
    webToolFileKey("a.md", "\\\\server\\share\\project"),
  )
})

test("native file creation exposes accurate counts before opening the diff", () => {
  const part: ToolPart = {
    id: "p",
    sessionID: "s",
    messageID: "m",
    callID: "c",
    type: "tool",
    tool: "write",
    state: {
      status: "completed",
      input: { path: "D:/ts5/demo.md", content: "# UI验收\nalpha\n中文\n" },
      metadata: { type: "create", filePath: "D:/ts5/demo.md", originalFile: null },
      output: "done",
      title: "write",
      time: { start: 1, end: 2 },
    },
  }
  expect(webToolFiles(part)[0]).toMatchObject({ file: "D:/ts5/demo.md", additions: 3, deletions: 0, counted: true })
  if (part.state.status !== "completed") throw new Error("fixture")
  expect(
    webToolFiles({ ...part, state: { ...part.state, input: { path: "empty.md", content: "" } } })[0],
  ).toMatchObject({ additions: 0, counted: true })
  expect(
    webToolFiles({ ...part, state: { status: "error", input: {}, error: "Denied", time: { start: 1, end: 2 } } }),
  ).toEqual([])
})

test("tool images accept previews, deduplicate live and saved attachments, and reject active URLs", () => {
  const image = { mime: "image/png", url: "data:image/png;base64,eA==", filename: "page.png" }
  const part: ToolPart = {
    id: "p",
    sessionID: "s",
    messageID: "m",
    callID: "c",
    type: "tool",
    tool: "pdf_render",
    state: {
      status: "completed",
      input: {},
      output: "",
      title: "render",
      time: { start: 1, end: 2 },
      metadata: {
        contentFiles: [
          image,
          { ...image, url: "javascript:alert(1)" },
          { ...image, url: "data:text/html;base64,eA==" },
        ],
      },
      attachments: [{ ...image, id: "f", sessionID: "s", messageID: "m", type: "file" }],
    },
  }
  expect(webToolAttachments(part)).toEqual([{ url: image.url, mime: image.mime, image: true, name: image.filename }])
})
