import { expect, test } from "bun:test"
import { formatClaudeCost, totalClaudeCost } from "../src-ink/claude-cost"

test("Claude cost boundary sums assistant message costs only", () => {
  const messages = [
    { info: { role: "user", cost: 99 }, parts: [] },
    { info: { role: "assistant", cost: 0.1256 }, parts: [] },
    { info: { role: "assistant", cost: 0.5 }, parts: [] },
  ] as never[]
  expect(totalClaudeCost(messages)).toBeCloseTo(0.6256)
  expect(formatClaudeCost(totalClaudeCost(messages))).toBe("$0.6256")
})
