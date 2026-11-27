import { describe, expect, test } from "bun:test"
import { normalizeWheelDelta, scrollHistoryPageSize, shouldMarkBoundaryGesture } from "./message-gesture"

test("batch projected history while preserving legacy and mixed paging", () => {
  expect(scrollHistoryPageSize("projected=next")).toBe(64)
  expect(scrollHistoryPageSize("projected=next&legacy=id")).toBe(16)
  expect(scrollHistoryPageSize("legacy=id")).toBe(16)
  expect(scrollHistoryPageSize()).toBe(16)
})

test("a cold scroll loads a small adjoining page before expanding an established native transcript", () => {
  const viewport = { contentHeight: 1800, height: 800 }
  expect(scrollHistoryPageSize("projected=next", viewport)).toBe(8)
  expect(scrollHistoryPageSize("projected=next&legacy=id", viewport)).toBe(16)
  expect(scrollHistoryPageSize("projected=next", { ...viewport, contentHeight: 5500 })).toBe(64)
})

describe("normalizeWheelDelta", () => {
  test("converts line mode to px", () => {
    expect(normalizeWheelDelta({ deltaY: 3, deltaMode: 1, rootHeight: 500 })).toBe(120)
  })

  test("converts page mode to container height", () => {
    expect(normalizeWheelDelta({ deltaY: -1, deltaMode: 2, rootHeight: 600 })).toBe(-600)
  })

  test("keeps pixel mode unchanged", () => {
    expect(normalizeWheelDelta({ deltaY: 16, deltaMode: 0, rootHeight: 600 })).toBe(16)
  })
})

describe("shouldMarkBoundaryGesture", () => {
  test("marks when nested scroller cannot scroll", () => {
    expect(
      shouldMarkBoundaryGesture({
        delta: 20,
        scrollTop: 0,
        scrollHeight: 300,
        clientHeight: 300,
      }),
    ).toBe(true)
  })

  test("marks when scrolling beyond top boundary", () => {
    expect(
      shouldMarkBoundaryGesture({
        delta: -40,
        scrollTop: 10,
        scrollHeight: 1000,
        clientHeight: 400,
      }),
    ).toBe(true)
  })

  test("marks when scrolling beyond bottom boundary", () => {
    expect(
      shouldMarkBoundaryGesture({
        delta: 50,
        scrollTop: 580,
        scrollHeight: 1000,
        clientHeight: 400,
      }),
    ).toBe(true)
  })

  test("does not mark when nested scroller can consume movement", () => {
    expect(
      shouldMarkBoundaryGesture({
        delta: 20,
        scrollTop: 200,
        scrollHeight: 1000,
        clientHeight: 400,
      }),
    ).toBe(false)
  })
})
