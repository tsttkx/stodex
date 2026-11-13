import { expect, test } from "bun:test"
import type { FileNode, Part } from "@stodex-ai/sdk/v2"
import { availableWebSessionDeliverables, webSessionDeliverables } from "./web-session-deliverables"

const text = (value: string): Part => ({
  id: value,
  sessionID: "session",
  messageID: "message",
  type: "text",
  text: value,
})

test("outputs collect standalone deliveries while prose, source code and tables remain project context", () => {
  const result = webSessionDeliverables(
    [
      text(
        [
          "See [README](./project/README.md) for context.",
          "| Reference |\n| --- |\n| [Plan](./PLAN.md) |",
          "[Source code](./src/app.tsx)",
          "[Report](./reports/report.pdf)",
          "- [Spreadsheet](./exports/data.xlsx)\n- [Data](./exports/data.json)",
          "[Web preview](./demo.html) · [Notes](./notes.md)",
          "[Outside](../secret.pdf) [Remote](https://example.com/report.pdf)",
          "`[Example](./example.pdf)`",
        ].join("\n\n"),
      ),
    ],
    "D:/project",
  )
  expect(result.files.map((file) => file.path)).toEqual([
    "notes.md",
    "demo.html",
    "exports/data.json",
    "exports/data.xlsx",
    "reports/report.pdf",
  ])
})

test("repeated deliveries move to the latest position and distinct folders keep their same-name files", () => {
  const result = webSessionDeliverables(
    [text("[First](./one/report.md)\n\n[Second](./two/report.md)"), text("[Latest](./one/report.md)")],
    "D:/project",
  )
  expect(result.files.map((file) => file.path)).toEqual(["one/report.md", "two/report.md"])
})

test("output availability skips deleted directories, shares listings and preserves attachments", async () => {
  const calls: string[] = []
  const node = (name: string, type: "file" | "directory"): FileNode => ({
    name,
    type,
    path: name,
    absolute: `D:/project/${name}`,
    ignored: false,
  })
  const result = await availableWebSessionDeliverables(
    [
      { name: "report.pdf", path: "reports/report.pdf" },
      { name: "notes.md", path: "reports/notes.md" },
      { name: "README.md", path: "deleted/README.md" },
      { name: "missing.pdf", path: "reports/missing.pdf" },
      { name: "attachment.pdf", path: "__attachments__/attached.pdf", data: "data:application/pdf;base64,AA==" },
    ],
    "D:/project",
    async (path) => {
      calls.push(path)
      if (path === ".") return [node("reports", "directory")]
      if (path === "reports") return [node("report.pdf", "file"), node("notes.md", "file")]
      throw new Error("A deleted directory must never be requested")
    },
  )
  expect(result.map((file) => file.name)).toEqual(["report.pdf", "notes.md", "attachment.pdf"])
  expect(calls).toEqual([".", "reports"])
})
