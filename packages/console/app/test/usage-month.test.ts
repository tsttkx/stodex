import { expect, test } from "bun:test"
import { usageMonth } from "../src/lib/usage-month"

test.each([
  [2026, 2, "America/New_York", "2026-03-01T05:00:00.000Z", "2026-04-01T04:00:00.000Z", 8, 23],
  [2026, 10, "America/New_York", "2026-11-01T04:00:00.000Z", "2026-12-01T05:00:00.000Z", 1, 25],
  [2026, 9, "Australia/Lord_Howe", "2026-09-30T13:30:00.000Z", "2026-10-31T13:00:00.000Z", 4, 23.5],
  [2026, 8, "America/Santiago", "2026-09-01T04:00:00.000Z", "2026-10-01T03:00:00.000Z", 6, 23],
  [2026, 1, "Asia/Kathmandu", "2026-01-31T18:15:00.000Z", "2026-02-28T18:15:00.000Z", 1, 24],
] as const)("local day boundaries for %s/%s in %s", (year, month, zone, start, end, day, hours) => {
  const period = usageMonth(year, month, zone)
  expect(period.start.toISOString()).toBe(start)
  expect(period.end.toISOString()).toBe(end)
  expect((period.days[day - 1].end.getTime() - period.days[day - 1].start.getTime()) / 3_600_000).toBe(hours)
  expect(
    period.days.every((item, index) => index === 0 || item.start.getTime() === period.days[index - 1].end.getTime()),
  ).toBe(true)
})
test("leap years and skipped calendar days retain the calendar labels", () => {
  expect(usageMonth(2024, 1, "UTC").days).toHaveLength(29)
  const skipped = usageMonth(2011, 11, "Pacific/Apia").days[29]
  expect(skipped.date).toBe("2011-12-30")
  expect(skipped.start).toEqual(skipped.end)
})
test("invalid month and timezone arguments fail before a database query", () => {
  for (const [year, month] of [
    [NaN, 0],
    [2026, -1],
    [2026, 12],
    [2026, 0.5],
    [Infinity, 0],
  ])
    expect(() => usageMonth(year, month, "UTC")).toThrow("Invalid usage month")
  expect(() => usageMonth(2026, 0, "invalid")).toThrow()
})
