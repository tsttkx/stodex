import { expect, test } from "bun:test"
import { aggregateStats } from "../src-ink/claude-stats-panel"
import { fillDailyModelTokens } from "../src-claude/components/Stats"
import { toDateString } from "../src-claude/utils/statsCache"

test("Claude stats boundary aggregates session messages by model", () => {
  const now = Date.UTC(2026, 8, 12, 12)
  const sessions = [
    { id: "s1", time: { created: now - 1_000, updated: now + 2_000 } },
    { id: "s2", time: { created: now - 40 * 24 * 60 * 60 * 1000, updated: now } },
  ]
  const messages = {
    s1: [
      {
        info: {
          role: "assistant",
          providerID: "anthropic",
          modelID: "sonnet",
          time: { created: now },
          tokens: { input: 10, output: 20, reasoning: 3, cache: { read: 4, write: 1 } },
          cost: 0.25,
        },
        parts: [],
      },
    ],
    s2: [
      {
        info: {
          role: "assistant",
          providerID: "openai",
          modelID: "gpt",
          time: { created: now - 40 * 24 * 60 * 60 * 1000 },
          tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
          cost: 1,
        },
        parts: [],
      },
    ],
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

test("Claude stats excludes explicitly unknown token placeholders while preserving cost", () => {
  const now = Date.UTC(2026, 8, 12, 12)
  const history = [
    {
      session: { id: "usage", time: { created: now, updated: now + 3_000 } },
      messages: [
        assistant(now, 100, 25, 10, 5, 0.1, true),
        assistant(now + 1_000, 40, 15, 4, 2, 0.2),
        assistant(now + 2_000, 900_000, 800_000, 700_000, 600_000, 0.3, false, true),
        assistant(now + 3_000, 0, 0, 0, 0, 999, true, false),
      ],
    },
  ] as Parameters<typeof aggregateStats>[0]
  const stats = aggregateStats(history, "all", now)
  expect(stats.modelUsage.sonnet).toMatchObject({
    inputTokens: 140,
    outputTokens: 40,
    cacheReadInputTokens: 14,
    cacheCreationInputTokens: 7,
  })
  expect(stats.modelUsage.sonnet?.costUSD).toBeCloseTo(0.6)
  expect(stats.dailyModelTokens).toEqual([{ date: "2026-09-12", tokensByModel: { sonnet: 180 } }])
})

test("model chart fills missing local calendar days through today", () => {
  const now = new Date(2026, 8, 18, 12).getTime()
  expect(
    fillDailyModelTokens(
      [
        { date: "2026-09-14", tokensByModel: { sonnet: 10 } },
        { date: "2026-09-16", tokensByModel: { sonnet: 20 } },
      ],
      "all",
      now,
    ),
  ).toEqual([
    { date: "2026-09-14", tokensByModel: { sonnet: 10 } },
    { date: "2026-09-15", tokensByModel: {} },
    { date: "2026-09-16", tokensByModel: { sonnet: 20 } },
    { date: "2026-09-17", tokensByModel: {} },
    { date: "2026-09-18", tokensByModel: {} },
  ])
})

test("stats date keys preserve the local calendar day near midnight", () => {
  expect(toDateString(new Date(2026, 8, 18, 0, 30))).toBe("2026-09-18")
  expect(toDateString(new Date(2026, 8, 18, 23, 30))).toBe("2026-09-18")
})

test("Claude stats assigns resumed-session tokens to each message's local day", () => {
  const first = new Date(2026, 8, 15, 10).getTime()
  const resumed = new Date(2026, 8, 18, 10).getTime()
  const history = [
    {
      session: { id: "resumed", time: { created: first, updated: resumed } },
      messages: [assistant(first, 100, 20, 0, 0, 0.1), assistant(resumed, 200, 30, 0, 0, 0.2)],
    },
  ] as Parameters<typeof aggregateStats>[0]
  expect(aggregateStats(history, "all", resumed).dailyModelTokens).toEqual([
    { date: "2026-09-15", tokensByModel: { sonnet: 120 } },
    { date: "2026-09-18", tokensByModel: { sonnet: 230 } },
  ])
  expect(aggregateStats(history, "7d", resumed).dailyModelTokens).toEqual([
    { date: "2026-09-15", tokensByModel: { sonnet: 120 } },
    { date: "2026-09-18", tokensByModel: { sonnet: 230 } },
  ])
})

test("Claude stats spans every active day when one session crosses midnight or resumes later", () => {
  const first = new Date(2026, 8, 15, 23, 30).getTime()
  const last = new Date(2026, 8, 18, 0, 30).getTime()
  const history = [
    {
      session: { id: "resumed", time: { created: first, updated: last } },
      messages: [assistant(first, 10, 20, 0, 0, 0.1), assistant(last, 30, 40, 0, 0, 0.2)],
    },
  ] as Parameters<typeof aggregateStats>[0]
  expect(aggregateStats(history, "all", last)).toMatchObject({
    totalSessions: 1,
    totalDays: 4,
    activeDays: 2,
    firstSessionDate: "2026-09-15",
    lastSessionDate: "2026-09-18",
  })
})

test.each(["__proto__", "constructor", "toString", "hasOwnProperty", "ordinary-model"])(
  "Claude stats preserves usage for model %s",
  (modelID) => {
    const now = new Date(2026, 8, 18, 12).getTime()
    const history = [
      {
        session: { id: "usage", time: { created: now, updated: now + 1000 } },
        messages: [assistant(now, 10, 20, 4, 1, 0.1), assistant(now + 1000, 30, 40, 2, 3, 0.2)].map((message) => ({
          ...message,
          info: { ...message.info, modelID },
        })),
      },
    ] as Parameters<typeof aggregateStats>[0]
    const stats = aggregateStats(history, "all", now)
    expect(Object.keys(stats.modelUsage)).toEqual([modelID])
    expect(stats.modelUsage[modelID]).toMatchObject({
      inputTokens: 40,
      outputTokens: 60,
      cacheReadInputTokens: 6,
      cacheCreationInputTokens: 4,
    })
    expect(stats.modelUsage[modelID]?.costUSD).toBeCloseTo(0.3)
    expect(Object.entries(stats.dailyModelTokens[0]!.tokensByModel)).toEqual([[modelID, 100]])
    expect(JSON.parse(JSON.stringify(stats)).modelUsage[modelID].inputTokens).toBe(40)
  },
)

function assistant(
  created: number,
  input: number,
  output: number,
  read: number,
  write: number,
  cost: number,
  usageKnown?: boolean,
  costKnown?: boolean,
) {
  return {
    info: {
      role: "assistant",
      providerID: "anthropic",
      modelID: "sonnet",
      time: { created },
      tokens: { input, output, reasoning: 0, cache: { read, write } },
      cost,
      ...(usageKnown === undefined ? {} : { usageKnown }),
      ...(costKnown === undefined ? {} : { costKnown }),
    },
    parts: [],
  }
}
