import { expect, test } from "bun:test"
import { lazy } from "../../src/util/lazy"

test("a failed initialization does not cache an undefined value", () => {
  const result = { ready: true }
  let attempts = 0
  const load = lazy(() => {
    attempts++
    if (attempts === 1) throw new Error("initialization failed")
    return result
  })
  expect(load).toThrow("initialization failed")
  expect(load()).toBe(result)
  expect(load()).toBe(result)
  expect(attempts).toBe(2)
})

test("undefined remains a valid cached result", () => {
  let attempts = 0
  const load = lazy(() => {
    attempts++
    return undefined
  })
  expect(load()).toBeUndefined()
  expect(load()).toBeUndefined()
  expect(attempts).toBe(1)
})
