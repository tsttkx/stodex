import { expect, test } from "bun:test"
import { isAllowedCorsOrigin, isAllowedRequestOrigin } from "../src/cors"

test.each([
  "oc://renderer.evil",
  "oc://renderer@other.test",
  "http://localhost:1234@other.test",
  "http://127.0.0.1:1234@other.test",
  "http://localhost:99999",
  "http://localhost:1234/path",
  "https://app.opencode.ai.other.test",
  "https://opencode.ai@other.test",
  "https://stodex.ai",
])("rejects a lookalike or malformed renderer origin: %s", (origin) => {
  expect(isAllowedCorsOrigin(origin)).toBe(false)
})

test.each([
  undefined,
  "http://localhost",
  "http://localhost:1234",
  "http://127.0.0.1",
  "http://127.0.0.1:1234",
  "oc://renderer",
  "tauri://localhost",
  "http://tauri.localhost",
  "https://tauri.localhost",
  "https://opencode.ai",
  "https://app.opencode.ai",
])("preserves supported renderer origins: %s", (origin) => {
  expect(isAllowedCorsOrigin(origin)).toBe(true)
})

test("keeps explicitly configured and same-host origins available", () => {
  expect(isAllowedCorsOrigin("https://custom.test", { cors: ["https://custom.test"] })).toBe(true)
  expect(isAllowedCorsOrigin("https://other.test")).toBe(false)
  expect(isAllowedRequestOrigin("https://custom.test", "custom.test")).toBe(true)
  expect(isAllowedRequestOrigin("https://other.test", "custom.test")).toBe(false)
})
