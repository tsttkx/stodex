import { expect, test } from "bun:test"
import { computeWheelStep, initWheelAccel, readScrollSpeedBase } from "../src-claude/components/ScrollKeybindingHandler"

test("Claude wheel acceleration defers the first opposite-direction event", () => {
  const state = initWheelAccel(false, 1)

  expect(computeWheelStep(state, 1, 100)).toBeGreaterThan(0)
  expect(computeWheelStep(state, -1, 200)).toBe(0)
  expect(computeWheelStep(state, -1, 300)).toBeGreaterThan(0)
})

test("the Claude scroll speed setting gives three rows per ordinary wheel tick", () => {
  const previous = process.env.CLAUDE_CODE_SCROLL_SPEED
  try {
    process.env.CLAUDE_CODE_SCROLL_SPEED = "3"
    const state = initWheelAccel(false, readScrollSpeedBase())
    expect(computeWheelStep(state, 1, 1000)).toBe(3)
    expect(computeWheelStep(state, 1, 1500)).toBe(3)
    expect(computeWheelStep(initWheelAccel(false, readScrollSpeedBase()), -1, 1000)).toBe(3)
    process.env.CLAUDE_CODE_SCROLL_SPEED = "5"
    expect(computeWheelStep(initWheelAccel(false, readScrollSpeedBase()), 1, 1000)).toBe(5)
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_SCROLL_SPEED
    else process.env.CLAUDE_CODE_SCROLL_SPEED = previous
  }
})

test("Windows Terminal wheel packets keep their reported distance regardless of batching", () => {
  const wheel = initWheelAccel(false, 1, true)
  for (const direction of [-1, 1, -1] as const) {
    expect(Array.from({ length: 40 }, (_, i) => computeWheelStep(wheel, direction, i * 2))).toEqual(Array(40).fill(1))
  }
  const half = initWheelAccel(false, 0.5, true)
  expect([1, 2, 3, 4].map(i => computeWheelStep(half, 1, i))).toEqual([0, 1, 0, 1])
})
