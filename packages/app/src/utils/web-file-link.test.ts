import { describe, expect, test } from "bun:test"
import {
  knownFileLink,
  localFileLink,
  previewFileLink,
  previewImageSource,
  previewMediaMime,
  previewMime,
  recordedFilePaths,
  sourceFile,
} from "./web-file-link"
import type { ToolPart } from "@stodex-ai/sdk/v2"

test("source files stay source while rendered documents retain their preview entry", () => {
  for (const path of [
    "counter.js",
    "types.TS",
    "styles.css",
    "image.svg",
    "service.py",
    "package.json",
    "rules.yaml",
    "paper.tex",
  ])
    expect(sourceFile(path)).toBe(true)
  for (const path of ["page.html", "page.HTM", "notes.md", "report.pdf", "picture.png", "output.txt"])
    expect(sourceFile(path)).toBe(false)
})

test("legacy completed shell deliveries supply literal paths without evaluating expressions", () => {
  const part: ToolPart = {
    id: "p",
    sessionID: "s",
    messageID: "m",
    callID: "c",
    type: "tool",
    tool: "bash",
    state: {
      status: "completed",
      input: {
        command: `python convert.py 'C:\\Users\\PC\\Downloads\\试卷（模板版）.md'; cat '/Users/ts/Downloads/notes.md'; cat "$dir/secret.md"`,
      },
      output: "",
      title: "",
      metadata: {},
      time: { start: 1, end: 2 },
    },
  }
  expect(recordedFilePaths([part])).toEqual([
    "C:\\Users\\PC\\Downloads\\试卷（模板版）.md",
    "/Users/ts/Downloads/notes.md",
  ])
  expect(recordedFilePaths([{ ...part, state: { status: "pending", input: part.state.input, raw: "" } }])).toEqual([])
})

test("resolves recorded session documents outside the workspace without guessing", () => {
  const name = "已审核-NCT信息学专项测评三级模拟卷（模板版）.md"
  const path = `C:/Users/PC/Downloads/${name}`
  expect(knownFileLink(name, [path, path.replaceAll("/", "\\")], "D:/project")).toBe(path)
  expect(knownFileLink(path.replaceAll("/", "\\"), [path], "D:/project")).toBe(path)
  expect(knownFileLink(path, [], "D:/project")).toBeUndefined()
  expect(knownFileLink(name, [path, `D:/other/${name}`], "D:/project")).toBeUndefined()
  expect(knownFileLink(name, [], "D:/project")).toBeUndefined()
  expect(knownFileLink(name, [`C:/Users/../Downloads/${name}`], "D:/project")).toBeUndefined()
  expect(knownFileLink("notes.md", ["/Users/ts/Downloads/notes.md"], "/Users/ts/project")).toBe(
    "/Users/ts/Downloads/notes.md",
  )
})

describe("message file targets", () => {
  test("accepts encoded and Windows paths inside the current workspace", () => {
    expect(localFileLink("D:/project/说明.pdf", "D:\\project")).toBe("说明.pdf")
    expect(localFileLink("file:///D:/project/a%20b.txt", "D:\\project")).toBe("a b.txt")
    expect(localFileLink("./docs/report.pdf#page=2", "/project")).toBe("docs/report.pdf")
    expect(localFileLink("/project/docs/report.pdf", "/project")).toBe("docs/report.pdf")
  })
  test("rejects unrelated web links, traversal, unsafe schemes and out-of-workspace files", () => {
    for (const href of [
      "https://example.com/a.pdf",
      "javascript:alert(1)",
      "../outside.pdf",
      "docs/%2e%2e/out.txt",
      "D:/private/a.pdf",
      "D:/project-other/a.txt",
      "a%00.txt",
      "//server/share/a.pdf",
      "#heading",
    ])
      expect(localFileLink(href, "D:/project")).toBeUndefined()
  })
})

describe("preview document resources", () => {
  test("resolves sibling and parent resources from the document directory", () => {
    expect(previewFileLink("image.png", "docs/guide.md", "D:/project")).toBe("docs/image.png")
    expect(previewFileLink("../assets/a%20b.png", "docs/guide.md", "D:/project")).toBe("assets/a b.png")
    expect(previewFileLink("./sub/../image.png", "docs/guide.md", "D:/project")).toBe("docs/image.png")
    expect(previewFileLink("file:///D:/project/assets/图.png", "docs/guide.md", "D:/project")).toBe("assets/图.png")
    expect(previewFileLink("a%2520b.png", "docs/guide.md", "D:/project")).toBe("docs/a%20b.png")
  })
  test("rejects resources without a workspace location and escapes beyond the workspace", () => {
    for (const href of [
      "../../private.png",
      "%2e%2e/%2e%2e/private.png",
      "javascript:x.png",
      "https://example.com/a.png",
      "//host/a.png",
      "a%00.png",
      "#section",
    ])
      expect(previewFileLink(href, "docs/guide.md", "D:/project")).toBeUndefined()
    expect(previewFileLink("image.png", "__attachments__/id/upload.md", "D:/project")).toBeUndefined()
  })
  test("uses CSP-compatible image data and preserves the SVG source-view boundary", () => {
    expect(previewImageSource({ content: "YWJj", encoding: "base64", mimeType: "image/png" })).toBe(
      "data:image/png;base64,YWJj",
    )
    expect(previewImageSource({ content: "<svg/>", mimeType: "image/svg+xml" })).toBeUndefined()
    expect(previewImageSource({ content: "hello", mimeType: "text/plain" })).toBeUndefined()
  })
  test("preserves canonical media MIME for allowed extensions and generic metadata", () => {
    const formats = {
      "clip.mp4": "video/mp4",
      "clip.webm": "video/webm",
      "track.MP3": "audio/mpeg",
      "track.wav": "audio/wav",
      "track.ogg": "audio/ogg",
      "track.m4a": "audio/mp4",
    }
    for (const [path, expected] of Object.entries(formats)) {
      expect(previewMediaMime(path)).toBe(expected)
      expect(previewMime(path, "application/octet-stream")).toBe(expected)
    }
    expect(previewMediaMime("preview.txt")).toBeUndefined()
    expect(previewMime("preview.txt", "video/mp4")).toBe("text/plain;charset=utf-8")
    expect(previewMime("report.pdf")).toBe("application/pdf")
  })
})
