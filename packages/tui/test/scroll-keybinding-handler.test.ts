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
