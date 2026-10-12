import { describe, expect, test } from "bun:test"
import { formatContextTokens } from "./web-context-format"

describe("Web token formatting", () => {
  test.each([
    [0, "0"],
    [12, "12"],
    [999, "999"],
    [1000, "1k"],
    [1049, "1k"],
    [1050, "1.1k"],
    [26_363, "26.4k"],
    [999_949, "999.9k"],
    [999_950, "1m"],
    [1_000_000, "1m"],
    [1_250_000, "1.3m"],
    [999_949_999, "999.9m"],
    [999_950_000, "1b"],
    [1_000_000_000, "1b"],
    [1_250_000_000, "1.3b"],
    [1_000_000_000_000, "1000b"],
  ] as const)("formats %s tokens as %s", (count, display) => {
    expect(formatContextTokens(count)).toBe(display)
  })

  test.each([undefined, null, Number.NaN, Number.POSITIVE_INFINITY])(
    "preserves unknown usage %s as unknown rather than zero",
    (count) => {
      expect(formatContextTokens(count)).toBe("—")
    },
  )
})
