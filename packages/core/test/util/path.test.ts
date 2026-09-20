import { expect, test } from "bun:test"
import { getFilenameTruncated, truncateMiddle } from "../../src/util/path"

test.each([0, 1, 2, 3, 4, 8, 12])("path truncation respects a budget of %s characters", (width) => {
  expect(truncateMiddle("abcdefgh", width).length).toBeLessThanOrEqual(width)
  expect(getFilenameTruncated("dir/long-name.ts", width).length).toBeLessThanOrEqual(width)
  expect(truncateMiddle("", width)).toBe("")
})

test("filename truncation preserves extensions when they fit", () => {
  expect(getFilenameTruncated("dir/long-name.ts", 8)).toBe("long….ts")
  expect(truncateMiddle("abcdefgh", 4)).toBe("ab…h")
})
