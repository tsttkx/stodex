import { expect, test } from "bun:test"
import stripAnsi from "strip-ansi"
import { stringWidth } from "@anthropic/ink"
import { ColorDiff, ColorFile } from "../src-ink/claude/color-diff"

test.each(["constructor", "__proto__", "toString", "constructor.ts", "__proto__.ts", "toString.ts"])(
  "file and diff highlighting accepts the filename %s",
  (filename) => {
    expect(new ColorFile("content", filename).render("dark", 80, false)?.map(stripAnsi).join("\n")).toContain("content")
    expect(
      new ColorDiff({ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-old", "+content"] }, null, filename)
        .render("dark", 80, false)
        ?.map(stripAnsi)
        .join("\n"),
    ).toContain("content")
  },
)

test.each(["👩‍💻", "🇨🇳", "👍🏽", "e\u0301"])("file wrapping preserves the grapheme %s", (grapheme) => {
  const rows = new ColorFile(`ab${grapheme}z`, "plain.txt").render("dark", 7, false)?.map(stripAnsi) ?? []
  expect(rows.some((row) => row.includes(grapheme))).toBe(true)
  expect(rows.every((row) => stringWidth(row) <= 7)).toBe(true)
})

test("diff wrapping preserves wide graphemes at an edge narrower than the grapheme", () => {
  const rows =
    new ColorDiff({ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: ["+👩‍💻x"] }, null, "plain.txt")
      .render("dark", 5, false)
      ?.map(stripAnsi) ?? []
  expect(rows.some((row) => row.includes("👩‍💻"))).toBe(true)
  expect(rows.join("")).toContain("x")
  expect(rows.length).toBeLessThanOrEqual(3)
})
