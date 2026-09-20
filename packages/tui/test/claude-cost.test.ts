import { expect, test } from "bun:test"
import { formatClaudeCost, formatClaudeSessionCost, totalClaudeCost } from "../src-ink/claude-cost"

test("Claude cost boundary sums assistant message costs only", () => {
  const messages = [
    { info: { role: "user", cost: 99 }, parts: [] },
    { info: { role: "assistant", cost: 0.1256 }, parts: [] },
    { info: { role: "assistant", cost: 0.5 }, parts: [] },
  ] as never[]
  expect(totalClaudeCost(messages)).toBeCloseTo(0.6256)
  expect(formatClaudeCost(totalClaudeCost(messages))).toBe("$0.6256")
})

test("Claude cost excludes explicitly unknown token placeholders while preserving cost and duration", () => {
  const messages = [
    assistant({ input: 100, output: 25, read: 10, write: 5, cost: 0.1, completed: 2_000, usageKnown: true }),
    assistant({ input: 40, output: 15, read: 4, write: 2, cost: 0.2, completed: 3_000 }),
    assistant({ input: 900_000, output: 800_000, read: 700_000, write: 600_000, cost: 0.3, completed: 4_000, usageKnown: false, costKnown: true }),
    assistant({ input: 0, output: 0, read: 0, write: 0, cost: 999, completed: 5_000, usageKnown: true, costKnown: false }),
  ] as never[]
  const report = formatClaudeSessionCost(messages)
  expect(report).toContain("140 input, 40 output, 14 cache read, 7 cache write ($0.6000)")
  expect(report).toContain("Total duration (API):  10s")
})

function assistant(input: {
  input: number
  output: number
  read: number
  write: number
  cost: number
  completed: number
  usageKnown?: boolean
  costKnown?: boolean
}) {
  return {
    info: {
      role: "assistant",
      modelID: "sonnet",
      cost: input.cost,
      time: { created: 1_000, completed: input.completed },
      tokens: { input: input.input, output: input.output, reasoning: 0, cache: { read: input.read, write: input.write } },
      ...(input.usageKnown === undefined ? {} : { usageKnown: input.usageKnown }),
      ...(input.costKnown === undefined ? {} : { costKnown: input.costKnown }),
    },
    parts: [],
  }
}
