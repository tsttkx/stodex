import { expect, test } from "bun:test"
import { applyCompatOverrides } from "../src/catalog/compat/apply"

test.each(["__proto__", "constructor", "toString"])("compat ignores undeclared own override keys (%s)", (key) => {
  const compat = { supportsReasoningEffort: true }
  applyCompatOverrides(compat, { [key]: { injected: true }, supportsReasoningEffort: false })
  expect(Object.getPrototypeOf(compat)).toBe(Object.prototype)
  expect(Object.keys(compat)).toEqual(["supportsReasoningEffort"])
  expect(compat.supportsReasoningEffort).toBe(false)
})

test("compat ignores inherited overrides while preserving explicit false and undefined defaults", () => {
  const overrides = { supportsStore: false, supportsReasoningEffort: undefined }
  Object.setPrototypeOf(overrides, { supportsReasoningEffort: false, supportsToolChoice: false })
  const compat = { supportsStore: true, supportsReasoningEffort: true, supportsToolChoice: true }
  applyCompatOverrides(compat, overrides)
  expect(compat).toEqual({ supportsStore: false, supportsReasoningEffort: true, supportsToolChoice: true })
})
