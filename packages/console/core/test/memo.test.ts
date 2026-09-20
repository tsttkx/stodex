import { expect, test } from "bun:test"
import { memo } from "../src/util/memo"

test("memo retries initialization after a synchronous failure", () => {
  const state = { attempts: 0 }
  const value = memo(() => {
    state.attempts++
    if (state.attempts === 1) throw new Error("configuration unavailable")
    return { ready: true }
  })
  expect(value).toThrow("configuration unavailable")
  expect(value()).toEqual({ ready: true })
  expect(value()).toBe(value())
  expect(state.attempts).toBe(2)
})

test.each([false, 0, "", null, undefined])("memo resets a loaded falsy value %p", async (input) => {
  const cleaned: unknown[] = []
  const value = memo(
    () => input,
    async (item) => {
      cleaned.push(item)
    },
  )
  await value.reset()
  expect(cleaned).toEqual([])
  expect(value()).toBe(input)
  await value.reset()
  expect(cleaned).toHaveLength(1)
  expect(cleaned).toEqual([input])
  await value.reset()
  expect(cleaned).toEqual([input])
})
