import { describe, expect, test } from "bun:test"
import { localFileLink, previewFileLink, previewImageSource } from "./web-file-link"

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
})
