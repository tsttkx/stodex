import { expect, test } from "bun:test"
import { localizedUrl, route, strip } from "./lib/language"

test("stats paths retain data inside provider and model names", () => {
  expect(strip("/data/custom/data")).toBe("/data/custom/data")
  expect(strip("/zh/data/compare/data/shared/other/model")).toBe("/data/compare/data/shared/other/model")
  expect(route("zh", "/data/custom/data")).toBe("/zh/data/custom/data")
  expect(localizedUrl("en", "/data/custom/data")).toBe("https://opencode.ai/data/custom/data")
})

test("stats paths normalize only the leading base and preserve suffixes", () => {
  expect(strip("custom/model")).toBe("/data/custom/model")
  expect(strip("/zh/data/")).toBe("/data/")
  expect(strip("/data")).toBe("/data/")
  expect(strip("/zh/data/custom/model?next=/data/#usage")).toBe("/data/custom/model?next=/data/#usage")
})
