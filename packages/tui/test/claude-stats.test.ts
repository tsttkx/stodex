import { expect, test } from "bun:test"
import { aggregateStats } from "../src-ink/claude-stats-panel"

test("Claude stats boundary aggregates session messages by model", () => {
  const now = Date.UTC(2026, 8, 12, 12)
  const sessions = [
    { id: "s1", time: { created: now - 1_000, updated: now + 2_000 } },
    { id: "s2", time: { created: now - 40 * 24 * 60 * 60 * 1000, updated: now } },
  ]
  const messages = {
    s1: [{ info: { role: "assistant", providerID: "anthropic", modelID: "sonnet", time: { created: now }, tokens: { input: 10, output: 20, reasoning: 3, cache: { read: 4, write: 1 } }, cost: 0.25 }, parts: [] }],
    s2: [{ info: { role: "assistant", providerID: "openai", modelID: "gpt", time: { created: now - 40 * 24 * 60 * 60 * 1000 }, tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 1 }, parts: [] }],
  }
  const history = sessions.map((session) => ({
    session,
    messages: messages[session.id as keyof typeof messages],
  })) as Parameters<typeof aggregateStats>[0]
  const stats = aggregateStats(history, "7d", now)
  expect(stats.totalSessions).toBe(1)
  expect(stats.totalMessages).toBe(1)
  expect(stats.modelUsage.sonnet).toMatchObject({
    inputTokens: 10,
    outputTokens: 20,
    cacheReadInputTokens: 4,
    cacheCreationInputTokens: 1,
    costUSD: 0.25,
  })
  expect(stats.modelUsage.gpt).toBeUndefined()
  expect(stats.dailyModelTokens).toEqual([{ date: "2026-09-12", tokensByModel: { sonnet: 30 } }])

  const all = aggregateStats(history, "all", now)
  expect(all.totalSessions).toBe(2)
  expect(all.modelUsage.gpt).toMatchObject({ inputTokens: 100, outputTokens: 200, costUSD: 1 })
})
