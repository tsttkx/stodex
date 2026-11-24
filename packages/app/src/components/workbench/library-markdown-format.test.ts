import { expect, test } from "bun:test"
import { formatFencedMarkdownRange } from "./library-markdown-format"

test("formatting fenced lines preserves adjacent fences, BOM, line endings and literal punctuation", () => {
  const source = "\uFEFF~~~text\r\nfirst\r\nliteral [a] *b* <br>\r\nlast\r\n~~~~\r\n"
  const start = source.indexOf("literal")
  const end = source.indexOf("\r\nlast")
  const prefix = "\uFEFF~~~text\r\nfirst\r\n~~~~\r\n"
  const suffix = "\r\n~~~text\r\nlast\r\n~~~~\r\n"
  const escaped = "literal \\[a\\] \\*b\\* \\<br\\>"
  for (const [style, sigil] of [
    ["paragraph", ""], ["heading1", "# "], ["heading2", "## "], ["heading3", "### "],
    ["orderedList", "1. "], ["bulletList", "- "], ["taskList", "- [ ] "],
  ] as const) {
    expect(formatFencedMarkdownRange(source, start, end, style)).toBe(prefix + sigil + escaped + suffix)
  }
  expect(formatFencedMarkdownRange(source, start, start + 7, "bold")).toBe(prefix + "**literal**" + escaped.slice(7) + suffix)
  expect(formatFencedMarkdownRange(source, start, start + 7, "italic")).toBe(prefix + "*literal*" + escaped.slice(7) + suffix)
  expect(formatFencedMarkdownRange(source, start, start + 7, "link", "https://example.com")).toBe(
    prefix + "[literal](<https://example.com>)" + escaped.slice(7) + suffix,
  )
  expect(formatFencedMarkdownRange(source, start, end, "link", "javascript:alert(1)")).toBeUndefined()
})

test("adjacent prose stays separate and incomplete fences are editable at EOF", () => {
  const closed = "Intro\n~~~\nselected\n~~~\nAfter"
  expect(formatFencedMarkdownRange(closed, closed.indexOf("selected"), closed.indexOf("selected") + 8, "paragraph"))
    .toBe("Intro\n\nselected\n\nAfter")
  const open = "~~~~\nfirst\nsecond"
  expect(formatFencedMarkdownRange(open, open.indexOf("first"), open.length, "orderedList")).toBe("1. first\n2. second")
  expect(formatFencedMarkdownRange(open, open.indexOf("second"), open.length, "taskList"))
    .toBe("~~~~\nfirst\n~~~~\n- [ ] second")
})
