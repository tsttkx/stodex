import { expect, test } from "bun:test"
import { formatMarketDate, formatMarketRange } from "./market-date"

const day = (start: number, end = start + 86_400_000) => ({
  date: "unused axis label",
  start,
  end,
  total: 1,
  authors: [],
})

test("market dates display the data year and UTC day", () => {
  expect(formatMarketDate(day(Date.UTC(2023, 11, 31)), "empty")).toBe("DEC 31 2023")
  expect(formatMarketDate(day(Date.UTC(2024, 1, 29)), "empty")).toBe("FEB 29 2024")
})

test("market date ranges retain both years at the year boundary", () => {
  expect(formatMarketRange([day(Date.UTC(2023, 11, 31)), day(Date.UTC(2024, 0, 1))], "empty")).toBe(
    "DEC 31 2023 → JAN 1 2024",
  )
  expect(formatMarketDate(day(Date.UTC(2023, 11, 31), Date.UTC(2024, 0, 2)), "empty")).toBe("DEC 31 2023 → JAN 1 2024")
  expect(formatMarketRange([day(Date.UTC(2024, 0, 1))], "empty")).toBe("JAN 1 2024")
})

test("empty market dates retain the translated fallback", () => {
  expect(formatMarketDate(undefined, "暂无数据")).toBe("暂无数据")
  expect(formatMarketRange([], "暂无数据")).toBe("暂无数据")
})
