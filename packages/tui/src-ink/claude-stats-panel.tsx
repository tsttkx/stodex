import type { Session } from "@opencode-ai/sdk/v2"
import { useMemo } from "react"
import { Stats } from "../src-claude/components/Stats"
import type { StatsLoader } from "../src-claude/components/Stats"
import type { LocalJSXCommandOnDone } from "../src-claude/types/command"
import type { ClaudeCodeStats, StatsDateRange } from "../src-claude/utils/stats"
import type { MessageBundle } from "./state"

type History = {
  sessions: Session[]
  loadMessages: (session: Session) => Promise<readonly MessageBundle[]>
}

type Props = {
  loadHistory: () => Promise<History>
  onDone: LocalJSXCommandOnDone
}

type HistoryEntry = {
  session: Session
  messages: readonly MessageBundle[]
}

export function ClaudeStatsPanel({ loadHistory, onDone }: Props) {
  const loadStats = useMemo<StatsLoader>(() => {
    const history = loadHistory().then((data) =>
      Promise.all(data.sessions.map(async (session) => ({
        session,
        messages: await data.loadMessages(session),
      }))),
    )
    return async (range) => aggregateStats(await history, range)
  }, [loadHistory])

  return <Stats loadStats={loadStats} onClose={onDone} />
}

export function aggregateStats(
  history: readonly HistoryEntry[],
  range: StatsDateRange,
  now = Date.now(),
): ClaudeCodeStats {
  const fromDate = range === "all"
    ? undefined
    : (() => {
        const date = new Date(now)
        date.setDate(date.getDate() - (range === "7d" ? 7 : 30) + 1)
        return toDateString(date)
      })()
  const sessions = history.flatMap((entry) => {
    const messages = entry.messages.toSorted((left, right) => left.info.time.created - right.info.time.created)
    const first = messages[0]
    const last = messages.at(-1)
    if (!first || !last) return []
    const date = toDateString(new Date(first.info.time.created))
    if (fromDate && date < fromDate) return []
    return [{
      ...entry,
      messages,
      date,
      duration: Math.max(0, last.info.time.created - first.info.time.created),
      hour: new Date(first.info.time.created).getHours(),
    }]
  })
  const dailyActivity = new Map<string, ClaudeCodeStats["dailyActivity"][number]>()
  const dailyModelTokens = new Map<string, Record<string, number>>()
  const modelUsage: ClaudeCodeStats["modelUsage"] = {}
  const hourCounts = new Map<number, number>()

  sessions.forEach((entry) => {
    const activity = dailyActivity.get(entry.date) ?? {
      date: entry.date,
      messageCount: 0,
      sessionCount: 0,
      toolCallCount: 0,
    }
    dailyActivity.set(entry.date, {
      ...activity,
      messageCount: activity.messageCount + entry.messages.length,
      sessionCount: activity.sessionCount + 1,
      toolCallCount: activity.toolCallCount + entry.messages.reduce(
        (total, message) => total + message.parts.filter((part) => part.type === "tool").length,
        0,
      ),
    })
    hourCounts.set(entry.hour, (hourCounts.get(entry.hour) ?? 0) + 1)

    entry.messages.forEach((message) => {
      if (message.info.role !== "assistant") return
      const model = message.info.modelID
      const usage = modelUsage[model] ?? {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        webSearchRequests: 0,
        costUSD: 0,
        contextWindow: 0,
        maxOutputTokens: 0,
      }
      modelUsage[model] = {
        ...usage,
        inputTokens: usage.inputTokens + message.info.tokens.input,
        outputTokens: usage.outputTokens + message.info.tokens.output,
        cacheReadInputTokens: usage.cacheReadInputTokens + message.info.tokens.cache.read,
        cacheCreationInputTokens: usage.cacheCreationInputTokens + message.info.tokens.cache.write,
        costUSD: usage.costUSD + message.info.cost,
      }
      const tokens = dailyModelTokens.get(entry.date) ?? {}
      tokens[model] = (tokens[model] ?? 0) + message.info.tokens.input + message.info.tokens.output
      dailyModelTokens.set(entry.date, tokens)
    })
  })

  const activity = [...dailyActivity.values()].toSorted((left, right) => left.date.localeCompare(right.date))
  const sessionStats = sessions.map((entry) => ({
    sessionId: entry.session.id,
    duration: entry.duration,
    messageCount: entry.messages.length,
    timestamp: entry.date,
  }))
  const firstSessionDate = sessionStats.reduce<string | null>(
    (first, session) => !first || session.timestamp < first ? session.timestamp : first,
    null,
  )
  const lastSessionDate = sessionStats.reduce<string | null>(
    (last, session) => !last || session.timestamp > last ? session.timestamp : last,
    null,
  )
  const longestSession = sessionStats.reduce<ClaudeCodeStats["longestSession"]>(
    (longest, session) => !longest || session.duration > longest.duration ? session : longest,
    null,
  )
  const peakActivityHour = [...hourCounts.entries()].reduce<[number, number] | undefined>(
    (peak, entry) => !peak || entry[1] > peak[1] ? entry : peak,
    undefined,
  )?.[0] ?? null

  return {
    totalSessions: sessionStats.length,
    totalMessages: sessionStats.reduce((total, session) => total + session.messageCount, 0),
    totalDays: firstSessionDate && lastSessionDate
      ? Math.ceil((new Date(lastSessionDate).getTime() - new Date(firstSessionDate).getTime()) / 86_400_000) + 1
      : 0,
    activeDays: activity.length,
    streaks: calculateStreaks(activity, now),
    dailyActivity: activity,
    dailyModelTokens: [...dailyModelTokens.entries()]
      .map(([date, tokensByModel]) => ({ date, tokensByModel }))
      .toSorted((left, right) => left.date.localeCompare(right.date)),
    longestSession,
    modelUsage,
    firstSessionDate,
    lastSessionDate,
    peakActivityDay: activity.length > 0
      ? activity.reduce((peak, day) => day.messageCount > peak.messageCount ? day : peak).date
      : null,
    peakActivityHour,
    totalSpeculationTimeSavedMs: 0,
  }
}

function calculateStreaks(
  activity: ClaudeCodeStats["dailyActivity"],
  now: number,
): ClaudeCodeStats["streaks"] {
  if (activity.length === 0) {
    return {
      currentStreak: 0,
      longestStreak: 0,
      currentStreakStart: null,
      longestStreakStart: null,
      longestStreakEnd: null,
    }
  }

  const activeDates = new Set(activity.map((day) => day.date))
  const checkDate = new Date(now)
  checkDate.setHours(0, 0, 0, 0)
  const currentDates: string[] = []
  while (activeDates.has(toDateString(checkDate))) {
    currentDates.push(toDateString(checkDate))
    checkDate.setDate(checkDate.getDate() - 1)
  }
  const streaks = [...activeDates].toSorted().reduce<Array<{ start: string; end: string; length: number }>>(
    (result, date) => {
      const previous = result.at(-1)
      if (!previous || dayDifference(previous.end, date) !== 1) {
        return [...result, { start: date, end: date, length: 1 }]
      }
      return [...result.slice(0, -1), { ...previous, end: date, length: previous.length + 1 }]
    },
    [],
  )
  const longest = streaks.reduce<(typeof streaks)[number] | undefined>(
    (result, streak) => !result || streak.length > result.length ? streak : result,
    undefined,
  )
  return {
    currentStreak: currentDates.length,
    longestStreak: longest?.length ?? 0,
    currentStreakStart: currentDates.at(-1) ?? null,
    longestStreakStart: longest?.start ?? null,
    longestStreakEnd: longest?.end ?? null,
  }
}

function dayDifference(left: string, right: string) {
  return Math.round((new Date(right).getTime() - new Date(left).getTime()) / 86_400_000)
}

function toDateString(date: Date) {
  return date.toISOString().split("T")[0]!
}
