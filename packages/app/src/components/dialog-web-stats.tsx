import { WebLoading } from "@/components/web-loading"
import { createMemo, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import type { ServerSDK } from "@/context/server-sdk"
import { useLanguage } from "@/context/language"
import { loadSessionV2Page } from "@/context/session-v2-history"
import { aggregateStats, toDateString, type WebStatsHistory, type WebStatsMessage } from "@/utils/web-stats"
import { loadCompactStatsSessions } from "@/utils/web-stats-sessions"
import { formatServerError } from "@/utils/server-errors"
import { WebTokenCalendar } from "./web-token-calendar"
import { ModelDistribution, TokenTrend } from "./web-usage-charts"

// Keep only numeric usage facts for recently read sessions. Transcript text, tool outputs
// and attachment data can be much larger than the calendar itself.
const recent = new WeakMap<
  ServerSDK,
  Map<string, { updated: number; at: number; messages: readonly WebStatsMessage[] }>
>()
const summaries = new WeakMap<ServerSDK, { at: number; history: WebStatsHistory }>()

export function DialogWebStats(props: { server: ServerSDK; weeklyDefault: boolean }) {
  const language = useLanguage()
  const control = { alive: true, abort: new AbortController() }
  const [state, setState] = createStore({
    history: [] as WebStatsHistory,
    range: (props.weeklyDefault ? "7d" : "all") as "7d" | "30d" | "all" | "custom",
    start: "",
    end: "",
    loading: true,
    loaded: 0,
    total: 0,
    error: "",
  })
  const current = () => control.alive
  const read = async () => {
    control.abort.abort()
    const abort = new AbortController()
    control.abort = abort
    setState({ loading: true, loaded: 0, total: 0, error: "" })
    await (async () => {
      const previous = summaries.get(props.server)
      if (previous && Date.now() - previous.at < 30_000) {
        setState("history", previous.history)
        return
      }
      const summary = await props.server.client.webSession.usageFacts({ signal: abort.signal, throwOnError: false })
      abort.signal.throwIfAborted()
      if (Array.isArray(summary.data)) {
        const sessions = new Map<string, WebStatsMessage[]>()
        for (const row of summary.data) {
          const messages = sessions.get(row.sessionID) ?? []
          const time = { created: row.created }
          messages.push({
            toolCount: row.tools,
            info:
              row.role === "user"
                ? { role: "user", time }
                : {
                    role: "assistant",
                    time,
                    modelID: row.model,
                    cost: row.cost,
                    tokens: {
                      input: row.input,
                      output: row.output,
                      reasoning: 0,
                      cache: { read: row.cacheRead, write: row.cacheWrite },
                    },
                  },
          })
          sessions.set(row.sessionID, messages)
        }
        const history = Array.from(sessions, ([id, messages]) => ({ session: { id }, messages }))
        summaries.set(props.server, { at: Date.now(), history })
        setState("history", history)
        return
      }
      if (!summary.response.ok && summary.response.status !== 404 && summary.response.status !== 405)
        throw summary.error
      const queue = await loadCompactStatsSessions(props.server, abort.signal)
      const history: WebStatsHistory = []
      const cache = recent.get(props.server) ?? new Map()
      recent.set(props.server, cache)
      const now = Date.now()
      for (const [id, entry] of cache) if (now - entry.at > 300_000) cache.delete(id)
      if (current()) setState("total", queue.length)
      // Loading statistics must not create one request stream per saved session.
      await Promise.all(
        Array.from({ length: Math.min(3, queue.length) }, async () => {
          while (queue.length && !abort.signal.aborted) {
            const session = queue.shift()!
            const cached = cache.get(session.id)
            if (cached?.updated === session.time.updated && now - cached.at < 60_000) {
              history.push({ session: { id: session.id }, messages: cached.messages })
              setState("loaded", history.length)
              continue
            }
            const client = props.server.ensureDirSdkContext(session.directory).client
            const messages = new Map<string, WebStatsHistory[number]["messages"][number]>()
            const projected = new Set<string>()
            const seen = new Set<string>()
            const next = { cursor: undefined as string | undefined }
            do {
              const result = await loadSessionV2Page(client, session, 200, next.cursor, abort.signal)
              result.items.forEach((item) => {
                const info = item.info
                if (!result.projectedIDs.has(info.id) && projected.has(info.id)) return
                messages.set(info.id, {
                  info:
                    info.role === "user"
                      ? { role: info.role, time: info.time }
                      : {
                          role: info.role,
                          time: info.time,
                          modelID: info.modelID,
                          tokens: info.tokens,
                          cost: info.cost,
                          usageKnown: !("usageKnown" in info) || info.usageKnown !== false,
                          costKnown: !("costKnown" in info) || info.costKnown !== false,
                        },
                  toolCount: item.parts.filter((part) => part.type === "tool").length,
                })
              })
              result.projectedIDs.forEach((id) => projected.add(id))
              if (result.cursor && seen.has(result.cursor)) throw new Error("Message history cursor did not advance")
              if (result.cursor) seen.add(result.cursor)
              next.cursor = result.cursor
            } while (next.cursor && !abort.signal.aborted)
            abort.signal.throwIfAborted()
            const facts = [...messages.values()]
            cache.set(session.id, { updated: session.time.updated, at: Date.now(), messages: facts })
            history.push({ session: { id: session.id }, messages: facts })
            if (current() && !abort.signal.aborted) setState("loaded", history.length)
          }
        }),
      )
      if (current() && !abort.signal.aborted) {
        summaries.set(props.server, { at: Date.now(), history })
        setState("history", history)
      }
    })()
      .catch((error: unknown) => {
        if (current() && !abort.signal.aborted) setState("error", formatServerError(error, language.t))
        abort.abort()
      })
      .finally(() => {
        if (current() && control.abort === abort) setState("loading", false)
      })
  }
  onMount(() => void read())
  onCleanup(() => {
    control.alive = false
    control.abort.abort()
  })
  const all = createMemo(() => aggregateStats(state.history, "all"))
  const today = toDateString(new Date())
  const period = createMemo(() => {
    if (state.range === "custom") return { start: state.start, end: state.end }
    if (state.range === "all") return { start: all().firstSessionDate ?? today, end: all().lastSessionDate ?? today }
    const start = new Date()
    start.setDate(start.getDate() - (state.range === "7d" ? 6 : 29))
    return { start: toDateString(start), end: today }
  })
  const valid = () => !!period().start && !!period().end && period().start <= period().end
  const stats = createMemo(() => (state.range === "all" ? all() : aggregateStats(state.history, period())))
  const number = (value: number) => value.toLocaleString()
  return (
    <div class="activity-stats" data-component="web-stats">
      <Show when={state.loading}>
        <div class="activity-stats-loading">
          <div class="activity-loading-tiles" aria-hidden="true"></div>
          <p>
            <WebLoading /> {language.t("web.activity.loading")}
            {state.total ? ` · ${state.loaded}/${state.total}` : ""}
          </p>
        </div>
      </Show>
      <Show when={state.error}>
        <p role="alert">{state.error}</p>
        <button onClick={() => void read()}>{language.t("web.settings.retry")}</button>
      </Show>
      <Show when={!state.loading && !state.error}>
        <WebTokenCalendar stats={all()} />
        <header class="activity-section-heading">
          <h2>{language.t("web.activity.breakdown")}</h2>
          <div role="group" aria-label={language.t("web.stats.range")} class="activity-segment">
            <For each={["7d", "30d", "all"] as const}>
              {(range) => (
                <button aria-pressed={state.range === range} onClick={() => setState("range", range)}>
                  {language.t(`web.stats.${range}`)}
                </button>
              )}
            </For>
            <button
              aria-pressed={state.range === "custom"}
              onClick={() => {
                if (state.range !== "custom") setState({ start: period().start, end: period().end, range: "custom" })
              }}
            >
              {language.t("web.stats.custom")}
            </button>
          </div>
        </header>
        <Show when={state.range === "custom"}>
          <div class="usage-range-fields">
            <label>
              {language.t("web.stats.from")}
              <input
                type="date"
                value={state.start}
                max={state.end || today}
                onInput={(event) => setState("start", event.currentTarget.value)}
              />
            </label>
            <label>
              {language.t("web.stats.to")}
              <input
                type="date"
                value={state.end}
                min={state.start}
                max={today}
                onInput={(event) => setState("end", event.currentTarget.value)}
              />
            </label>
          </div>
        </Show>
        <Show when={valid()} fallback={<p role="status">{language.t("web.stats.invalidRange")}</p>}>
          <div class="usage-charts">
            <TokenTrend stats={stats()} period={period()} />
            <ModelDistribution stats={stats()} />
          </div>
          <section class="usage-session-summary">
            <dl class="activity-summary">
              <For
                each={[
                  [language.t("web.stats.sessions"), number(stats().totalSessions)],
                  [language.t("web.stats.messages"), number(stats().totalMessages)],
                  [language.t("web.stats.activeDays"), number(stats().activeDays)],
                  [language.t("web.stats.longestStreak"), number(stats().streaks.longestStreak)],
                  [language.t("web.stats.currentStreak"), number(all().streaks.currentStreak)],
                  [
                    language.t("web.stats.longestSession"),
                    `${Math.round((stats().longestSession?.duration ?? 0) / 60_000)} min`,
                  ],
                  [language.t("web.stats.peakDay"), stats().peakActivityDay ?? "—"],
                  [
                    language.t("web.stats.peakHour"),
                    stats().peakActivityHour == null ? "—" : `${stats().peakActivityHour}:00`,
                  ],
                  [language.t("web.stats.firstSession"), stats().firstSessionDate ?? "—"],
                ]}
              >
                {(item) => (
                  <div>
                    <dt class="text-text-weak">{item[0]}</dt>
                    <dd class="text-16-medium">{item[1]}</dd>
                  </div>
                )}
              </For>
            </dl>
            <details class="usage-daily-details">
              <summary>{language.t("web.stats.activity")}</summary>
              <div data-scrollable tabIndex={0} class="max-h-60 overflow-auto">
                <table class="w-full text-left text-12-regular">
                  <thead>
                    <tr>
                      <th>{language.t("web.stats.date")}</th>
                      <th>{language.t("web.stats.sessions")}</th>
                      <th>{language.t("web.stats.messages")}</th>
                      <th>{language.t("web.stats.tools")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <For each={stats().dailyActivity}>
                      {(day) => (
                        <tr>
                          <td>{day.date}</td>
                          <td>{number(day.sessionCount)}</td>
                          <td>{number(day.messageCount)}</td>
                          <td>{number(day.toolCallCount)}</td>
                        </tr>
                      )}
                    </For>
                  </tbody>
                </table>
              </div>
            </details>
          </section>
          <p class="usage-data-note">{language.t("web.stats.recorded")}</p>
        </Show>
      </Show>
    </div>
  )
}
