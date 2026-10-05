import { expect, test } from "bun:test"
import { formatUsageTooltipDate } from "./usage-date"

test("usage tooltips display historical UTC dates without clock or refresh-time inference", () => {
  expect(formatUsageTooltipDate(Date.UTC(2023, 11, 31))).toBe("Dec 31, 2023")
  expect(formatUsageTooltipDate(Date.UTC(2024, 0, 1))).toBe("Jan 1, 2024")
  expect(formatUsageTooltipDate(Date.UTC(2024, 1, 29))).toBe("Feb 29, 2024")
})
