import { describe, expect, test } from "bun:test"
import { resolveAutoMemoryEnabled } from "../src-ink/memory/data"

describe("resolveAutoMemoryEnabled", () => {
  test("uses the configured value when the environment is unset", () => {
    expect(resolveAutoMemoryEnabled(false, undefined)).toBe(false)
    expect(resolveAutoMemoryEnabled(true, undefined)).toBe(true)
    expect(resolveAutoMemoryEnabled(undefined, undefined)).toBe(true)
  })

  test("copies CCB's disabling environment precedence", () => {
    expect(resolveAutoMemoryEnabled(true, "1")).toBe(false)
    expect(resolveAutoMemoryEnabled(true, "TRUE")).toBe(false)
  })

  test("copies CCB's explicit environment enable override", () => {
    expect(resolveAutoMemoryEnabled(false, "0")).toBe(true)
    expect(resolveAutoMemoryEnabled(false, "False")).toBe(true)
  })
})
