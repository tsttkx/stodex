import { describe, expect, test } from "bun:test"
import { localFileLink } from "./web-file-link"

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
