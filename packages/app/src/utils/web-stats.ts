import type { Session, AssistantMessage, Part } from "@stodex-ai/sdk/v2/client"

export type WebStatsRange = "7d" | "30d" | "all" | { start: string; end: string }
export type UsageBucket = {
  input: number
  output: number
  write: number
  read: number
  cost: number
  priced: number
}
type UsageInfo = Pick<AssistantMessage, "role" | "time" | "modelID" | "tokens" | "cost"> & {
  usageKnown?: boolean
  costKnown?: boolean
}
export type WebStatsMessage = {
  info: { role: "user"; time: { created: number } } | UsageInfo
  parts?: readonly Pick<Part, "type">[]
  toolCount?: number
}
export type WebStatsHistory = { session: Pick<Session, "id">; messages: readonly WebStatsMessage[] }[]
type HistoryEntry = WebStatsHistory[number]
export type WebStats = {
  totalSessions: number
  totalMessages: number
  totalDays: number
  activeDays: number
  streaks: {
    currentStreak: number
    longestStreak: number
    currentStreakStart: string | null
    longestStreakStart: string | null
    longestStreakEnd: string | null
  }
  dailyActivity: { date: string; messageCount: number; sessionCount: number; toolCallCount: number }[]
  dailyModelTokens: { date: string; tokensByModel: Record<string, number> }[]
  hourlyUsage: Map<number, UsageBucket>
  longestSession: { sessionId: string; duration: number; messageCount: number; timestamp: string } | null
  modelUsage: Record<
    string,
    {
      inputTokens: number
      outputTokens: number
      cacheReadInputTokens: number
      cacheCreationInputTokens: number
      webSearchRequests: number
      costUSD: number
      requests: number
      priced: number
      contextWindow: number
      maxOutputTokens: number
    }
  >
  firstSessionDate: string | null
  lastSessionDate: string | null
  peakActivityDay: string | null
  peakActivityHour: number | null
  totalSpeculationTimeSavedMs: number
}

// Direct port of the CLI statistics aggregator. Web only changes the history transport and rendering.
export function aggregateStats(history: readonly HistoryEntry[], range: WebStatsRange, now = Date.now()): WebStats {
  const fromDate =
    typeof range === "object"
      ? range.start
      : range === "all"
        ? undefined
        : (() => {
            const date = new Date(now)
            date.setDate(date.getDate() - (range === "7d" ? 7 : 30) + 1)
            return toDateString(date)
          })()
  const sessions = history.flatMap((entry) => {
    const messages = entry.messages
      .filter((message) => {
        if (!fromDate) return true
        const date = toDateString(new Date(message.info.time.created))
        return date >= fromDate && (typeof range !== "object" || date <= range.end)
      })
      .toSorted((left, right) => left.info.time.created - right.info.time.created)
    const first = messages[0]
    const last = messages.at(-1)
    if (!first || !last) return []
    const date = toDateString(new Date(first.info.time.created))
    return [
      {
        ...entry,
        messages,
        date,
        duration: Math.max(0, last.info.time.created - first.info.time.created),
        hour: new Date(first.info.time.created).getHours(),
      },
    ]
  })
  const dailyActivity = new Map<string, WebStats["dailyActivity"][number]>()
  const dailyModelTokens = new Map<string, Map<string, number>>()
  const modelUsage = new Map<string, WebStats["modelUsage"][string]>()
  const hourCounts = new Map<number, number>()
  const hourlyUsage = new Map<number, UsageBucket>()

  sessions.forEach((entry) => {
    const messagesByDate = Map.groupBy(entry.messages, (message) => toDateString(new Date(message.info.time.created)))
    messagesByDate.forEach((messages, date) => {
      const activity = dailyActivity.get(date) ?? {
        date,
        messageCount: 0,
        sessionCount: 0,
        toolCallCount: 0,
      }
      dailyActivity.set(date, {
        ...activity,
        messageCount: activity.messageCount + messages.length,
        sessionCount: activity.sessionCount + 1,
        toolCallCount:
          activity.toolCallCount +
          messages.reduce(
            (total, message) =>
              total + (message.toolCount ?? message.parts?.filter((part) => part.type === "tool").length ?? 0),
            0,
          ),
      })
    })
    hourCounts.set(entry.hour, (hourCounts.get(entry.hour) ?? 0) + 1)

    entry.messages.forEach((message) => {
      if (message.info.role !== "assistant") return
      const model = message.info.modelID
      const usage = modelUsage.get(model) ?? {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        webSearchRequests: 0,
        costUSD: 0,
        requests: 0,
        priced: 0,
        contextWindow: 0,
        maxOutputTokens: 0,
      }
      const usageKnown = !("usageKnown" in message.info) || message.info.usageKnown !== false
      const costKnown = !("costKnown" in message.info) || message.info.costKnown !== false
      const hour = new Date(message.info.time.created)
      const timestamp = hour.getTime() - (hour.getMinutes() * 60 + hour.getSeconds()) * 1000 - hour.getMilliseconds()
      const bucket = hourlyUsage.get(timestamp) ?? { input: 0, output: 0, write: 0, read: 0, cost: 0, priced: 0 }
      if (usageKnown) {
        bucket.input += message.info.tokens.input
        bucket.output += message.info.tokens.output
        bucket.write += message.info.tokens.cache.write
        bucket.read += message.info.tokens.cache.read
      }
      if (costKnown) {
        bucket.cost += message.info.cost
        bucket.priced++
      }
      hourlyUsage.set(timestamp, bucket)
      modelUsage.set(model, {
        ...usage,
        requests: usage.requests + 1,
        priced: usage.priced + Number(costKnown),
        inputTokens: usage.inputTokens + (usageKnown ? message.info.tokens.input : 0),
        outputTokens: usage.outputTokens + (usageKnown ? message.info.tokens.output : 0),
        cacheReadInputTokens: usage.cacheReadInputTokens + (usageKnown ? message.info.tokens.cache.read : 0),
        cacheCreationInputTokens: usage.cacheCreationInputTokens + (usageKnown ? message.info.tokens.cache.write : 0),
        costUSD: usage.costUSD + (costKnown ? message.info.cost : 0),
      })
      const date = toDateString(new Date(message.info.time.created))
      const tokens = dailyModelTokens.get(date) ?? new Map<string, number>()
      tokens.set(
        model,
        (tokens.get(model) ?? 0) + (usageKnown ? message.info.tokens.input + message.info.tokens.output : 0),
      )
      dailyModelTokens.set(date, tokens)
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
    (first, session) => (!first || session.timestamp < first ? session.timestamp : first),
    null,
  )
  const lastSessionDate = activity.at(-1)?.date ?? null
  const longestSession = sessionStats.reduce<WebStats["longestSession"]>(
    (longest, session) => (!longest || session.duration > longest.duration ? session : longest),
    null,
  )
  const peakActivityHour =
    [...hourCounts.entries()].reduce<[number, number] | undefined>(
      (peak, entry) => (!peak || entry[1] > peak[1] ? entry : peak),
      undefined,
    )?.[0] ?? null

  return {
    totalSessions: sessionStats.length,
    totalMessages: sessionStats.reduce((total, session) => total + session.messageCount, 0),
    totalDays:
      firstSessionDate && lastSessionDate
        ? Math.ceil((new Date(lastSessionDate).getTime() - new Date(firstSessionDate).getTime()) / 86_400_000) + 1
        : 0,
    activeDays: activity.length,
    streaks: calculateStreaks(activity, now),
    dailyActivity: activity,
    dailyModelTokens: [...dailyModelTokens.entries()]
      .map(([date, tokensByModel]) => ({ date, tokensByModel: Object.fromEntries(tokensByModel) }))
      .toSorted((left, right) => left.date.localeCompare(right.date)),
    longestSession,
    modelUsage: Object.fromEntries(modelUsage),
    hourlyUsage,
    firstSessionDate,
    lastSessionDate,
    peakActivityDay:
      activity.length > 0
        ? activity.reduce((peak, day) => (day.messageCount > peak.messageCount ? day : peak)).date
        : null,
    peakActivityHour,
    totalSpeculationTimeSavedMs: 0,
  }
}

function calculateStreaks(activity: WebStats["dailyActivity"], now: number): WebStats["streaks"] {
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
  const streaks = [...activeDates]
    .toSorted()
    .reduce<Array<{ start: string; end: string; length: number }>>((result, date) => {
      const previous = result.at(-1)
      if (!previous || dayDifference(previous.end, date) !== 1) {
        return [...result, { start: date, end: date, length: 1 }]
      }
      return [...result.slice(0, -1), { ...previous, end: date, length: previous.length + 1 }]
    }, [])
  const longest = streaks.reduce<(typeof streaks)[number] | undefined>(
    (result, streak) => (!result || streak.length > result.length ? streak : result),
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

export function toDateString(date: Date) {
  return [
    String(date.getFullYear()).padStart(4, "0"),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-")
}
