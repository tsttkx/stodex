import { expect, test } from "bun:test"
import { aggregateStats } from "../src-ink/claude-stats-panel"

test("Claude stats boundary aggregates session messages by model", () => {
  const now = Date.now()
  const sessions = [
    { id: "s1", time: { created: now - 1_000, updated: now + 2_000 } },
    { id: "s2", time: { created: now - 40 * 24 * 60 * 60 * 1000, updated: now } },
  ] as never[]
  const messages = {
    s1: [{ info: { role: "assistant", providerID: "anthropic", modelID: "sonnet", time: { created: now }, tokens: { input: 10, output: 20, reasoning: 3, cache: { read: 4, write: 1 } }, cost: 0.25 }, parts: [] }],
    s2: [{ info: { role: "assistant", providerID: "openai", modelID: "gpt", time: { created: now - 40 * 24 * 60 * 60 * 1000 }, tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 1 }, parts: [] }],
  } as never
  const stats = aggregateStats(sessions, messages, "7d")
  expect(stats.sessions).toBe(1)
  expect(stats.tokens).toBe(38)
  expect(stats.models[0]?.name).toBe("anthropic/sonnet")
})
