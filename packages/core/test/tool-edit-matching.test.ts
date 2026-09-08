import { describe, expect, test } from "bun:test"
import { applyEditToFile, findActualString, preserveQuoteStyle, stripTrailingWhitespace } from "../src/tool/edit"

describe("Claude edit matching", () => {
  test("finds curly quote text when the model supplied straight quotes", () => {
    expect(findActualString("const value = ‘ready’", "const value = 'ready'")).toBe("const value = ‘ready’")
  })

  test("preserves the file quote style in replacement text", () => {
    expect(preserveQuoteStyle("'ready'", "‘ready’", "'done'")).toBe("‘done’")
  })

  test("keeps apostrophes in contractions as closing curly quotes", () => {
    expect(preserveQuoteStyle("'old'", "‘old’", "'it's'")).toBe("‘it’s’")
  })

  test("strips replacement line-end whitespace while preserving line endings", () => {
    expect(stripTrailingWhitespace("one  \r\ntwo\t\nthree")).toBe("one\r\ntwo\nthree")
  })

  test("removes the following newline when deleting a line without one", () => {
    expect(applyEditToFile("first\nsecond\n", "second", "")).toBe("first\n")
  })

  test("treats replacement text literally instead of expanding dollar tokens", () => {
    expect(applyEditToFile("value", "value", "$&-$1")).toBe("$&-$1")
  })
})
