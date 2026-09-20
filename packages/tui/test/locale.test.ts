import { expect, test } from "bun:test"
import { Locale } from "../src-ink/public/util/locale"

test.each([0, 1, 2, 3, 4, 8, 12])("text truncation respects a budget of %s characters", (width) => {
  for (const truncate of [Locale.truncate, Locale.truncateLeft, Locale.truncateMiddle]) {
    expect(truncate("abcdefgh", width).length).toBeLessThanOrEqual(width)
    expect(truncate("", width)).toBe("")
  }
})

test("text truncation retains the requested side and an ellipsis", () => {
  expect(Locale.truncate("abcdef", 4)).toBe("abc…")
  expect(Locale.truncateLeft("abcdef", 4)).toBe("…def")
  expect(Locale.truncateMiddle("abcdef", 4)).toBe("ab…f")
})
