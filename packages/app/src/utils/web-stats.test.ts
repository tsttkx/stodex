import { describe, expect, test } from "bun:test"
import type { AssistantMessage, Session } from "@stodex-ai/sdk/v2/client"
import { aggregateStats, type WebStatsHistory } from "./web-stats"
import { usageTrend } from "./web-usage-trend"

const now = new Date(2026, 9, 7, 12).getTime()
const session: Session = {
  id: "ses_stats",
  slug: "stats",
  title: "Statistics",
  projectID: "project",
  directory: "/repo",
  version: "1",
  time: { created: 1, updated: now },
}

function message(
  day: number,
  overrides: Partial<AssistantMessage> & { usageKnown?: boolean; costKnown?: boolean } = {},
) {
  const info = {
    id: `msg_stats_${day}`,
    role: "assistant" as const,
    sessionID: session.id,
    parentID: "user",
    time: { created: new Date(2026, 9, day, 10).getTime(), completed: new Date(2026, 9, day, 10, 1).getTime() },
    agent: "general",
    mode: "general",
    modelID: "luna",
    providerID: "tiaohe",
    path: { cwd: "/repo", root: "/repo" },
    cost: 0.25,
    tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 10, write: 5 } },
    ...overrides,
  } satisfies AssistantMessage
  return { info, parts: [] }
}

describe("Web CLI statistics aggregation", () => {
  test("custom dates include both endpoints and preserve inactive days and weighted cache rates", () => {
    const period = { start: "2026-10-02", end: "2026-10-05" }
    const history = [{ session, messages: [message(1), message(2), message(5), message(6)] }]
    const stats = aggregateStats(history, period, now)
    expect(stats.modelUsage.luna).toMatchObject({ requests: 2, priced: 2, inputTokens: 200, outputTokens: 40 })
    const daily = usageTrend(stats.hourlyUsage, period)
    expect(daily.points.map((p) => p.input)).toEqual([100, 0, 0, 100])
    expect(daily.points.map((p) => p.hit)).toEqual([10 / 115, undefined, undefined, 10 / 115])
    const single = usageTrend(stats.hourlyUsage, { start: period.start, end: period.start })
    expect(single.hourly).toBe(true)
    expect(single.points[10]).toMatchObject({ input: 100, read: 10, priced: 1, cost: 0.25 })
    const long = usageTrend(stats.hourlyUsage, { start: "2025-10-01", end: "2026-10-31" })
    expect(long.monthly).toBe(true)
    expect(long.points).toHaveLength(13)
    expect(long.points.at(-1)).toMatchObject({ input: 200, read: 20 })
  })

  test("7 days, 30 days and all use message dates when one session resumes later", () => {
    const history: WebStatsHistory = [{ session, messages: [message(-40), message(-10), message(1), message(7)] }]
    expect(aggregateStats(history, "7d", now)).toMatchObject({
      totalSessions: 1,
      totalMessages: 2,
      activeDays: 2,
      firstSessionDate: "2026-10-01",
      lastSessionDate: "2026-10-07",
    })
    expect(aggregateStats(history, "30d", now)).toMatchObject({ totalSessions: 1, totalMessages: 3, activeDays: 3 })
    expect(aggregateStats(history, "all", now)).toMatchObject({ totalSessions: 1, totalMessages: 4, activeDays: 4 })
  })

  test("unknown usage and cost are independently excluded instead of accumulating placeholder values", () => {
    const stats = aggregateStats(
      [
        {
          session,
          messages: [
            message(5),
            message(6, { usageKnown: false }),
            message(7, { costKnown: false }),
            message(4, { usageKnown: false, costKnown: false }),
          ],
        },
      ],
      "all",
      now,
    )
    expect(stats.totalMessages).toBe(4)
    expect(stats.modelUsage.luna).toMatchObject({
      inputTokens: 200,
      outputTokens: 40,
      cacheReadInputTokens: 20,
      cacheCreationInputTokens: 10,
      costUSD: 0.5,
    })
    expect(stats.dailyModelTokens).toEqual([
      { date: "2026-10-04", tokensByModel: { luna: 0 } },
      { date: "2026-10-05", tokensByModel: { luna: 120 } },
      { date: "2026-10-06", tokensByModel: { luna: 0 } },
      { date: "2026-10-07", tokensByModel: { luna: 120 } },
    ])
  })

  test("archived sessions contribute activity and streaks without mutating history order", () => {
    const history: WebStatsHistory = [
      { session, messages: [message(7), message(5), message(6)] },
      {
        session: { ...session, id: "ses_archived", time: { ...session.time, archived: now } },
        messages: [message(1), message(2), message(3)],
      },
    ]
    const before = structuredClone(history)
    const stats = aggregateStats(history, "all", now)
    expect(stats).toMatchObject({
      totalSessions: 2,
      totalMessages: 6,
      activeDays: 6,
      totalDays: 7,
      streaks: {
        currentStreak: 3,
        longestStreak: 3,
        currentStreakStart: "2026-10-05",
        longestStreakStart: "2026-10-01",
        longestStreakEnd: "2026-10-03",
      },
    })
    expect(history).toEqual(before)
  })

  test("empty or out-of-range histories have no invented activity or usage", () => {
    const stats = aggregateStats([{ session, messages: [message(-40)] }], "7d", now)
    expect(stats).toMatchObject({
      totalSessions: 0,
      totalMessages: 0,
      activeDays: 0,
      firstSessionDate: null,
      lastSessionDate: null,
      longestSession: null,
      peakActivityDay: null,
      peakActivityHour: null,
      modelUsage: {},
      dailyModelTokens: [],
      streaks: { currentStreak: 0, longestStreak: 0 },
    })
    expect(aggregateStats([], "all", now)).toEqual(stats)
  })
})
