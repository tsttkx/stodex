import { describe, expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createRefCountMap } from "./refcount"
import { pathKey } from "./path-key"

describe("createRefCountMap", () => {
  test.each([false, 0, "", undefined, null])("shares falsy cached value %p until its last owner leaves", (value) => {
    const created: string[] = []
    const removed: string[] = []
    const map = createRefCountMap(
      (key) => {
        created.push(key)
        return value
      },
      (key) => removed.push(key),
    )
    const first = createRoot((dispose) => {
      expect(map("key")).toBe(value)
      return dispose
    })
    const second = createRoot((dispose) => {
      expect(map("key")).toBe(value)
      return dispose
    })
    expect(created).toEqual(["key"])
    first()
    expect(removed).toEqual([])
    second()
    expect(removed).toEqual(["key"])
  })

  test("removes an item after its last owner is disposed", () => {
    const removed: string[] = []
    const map = createRefCountMap(
      (key) => key,
      (key) => removed.push(key),
    )
    const first = createRoot((dispose) => {
      map("/project")
      return dispose
    })
    const second = createRoot((dispose) => {
      map("/project")
      return dispose
    })

    first()
    expect(removed).toEqual([])
    second()
    expect(removed).toEqual(["/project"])
  })

  test("keeps equivalent path consumers until the last owner is disposed", () => {
    const removed: string[] = []
    const map = createRefCountMap(
      (key) => key,
      (key) => removed.push(key),
      pathKey,
    )
    const first = createRoot((dispose) => {
      map("C:\\repo")
      return dispose
    })
    const second = createRoot((dispose) => {
      map("C:/repo/")
      return dispose
    })

    first()
    expect(removed).toEqual([])
    second()
    expect(removed).toEqual(["C:/repo"])
  })
})
