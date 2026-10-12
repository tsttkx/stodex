import { createEffect, createMemo, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Dialog } from "@stodex-ai/ui/dialog"
import { useDialogContext } from "@kobalte/core/dialog"
import type { ServerSDK } from "@/context/server-sdk"
import { useLanguage } from "@/context/language"
import { loadSessionV2Page } from "@/context/session-v2-history"
import { aggregateStats, type WebStatsHistory, type WebStatsRange } from "@/utils/web-stats"
import { loadWebStatsSessions } from "@/utils/web-stats-sessions"
import { formatServerError } from "@/utils/server-errors"
import { formatContextTokens } from "@/utils/web-context-format"
import "./dialog-web-workflows.css"

export function DialogWebStats(props: { server: ServerSDK; current: () => boolean }) {
  const language = useLanguage()
  const modal = useDialogContext()
  const control = { alive: true, abort: new AbortController() }
  const [state, setState] = createStore({
    history: [] as WebStatsHistory,
    range: "7d" as WebStatsRange,
    tab: "overview" as "overview" | "models",
    loading: true,
    loaded: 0,
    total: 0,
    error: "",
  })
  const current = () => control.alive && props.current() && modal.isOpen()
  const read = async () => {
    control.abort.abort()
    const abort = new AbortController()
    control.abort = abort
    setState({ loading: true, loaded: 0, total: 0, error: "" })
    await (async () => {
      const queue = await loadWebStatsSessions(props.server, abort.signal)
      const history: WebStatsHistory = []
      if (current()) setState("total", queue.length)
      // Loading statistics must not create one request stream per saved session.
      await Promise.all(
        Array.from({ length: Math.min(3, queue.length) }, async () => {
          while (queue.length && !abort.signal.aborted) {
            const session = queue.shift()!
            const client = props.server.ensureDirSdkContext(session.directory).client
            const messages = new Map<string, WebStatsHistory[number]["messages"][number]>()
            const projected = new Set<string>()
            const seen = new Set<string>()
            const next = { cursor: undefined as string | undefined }
            do {
              const result = await loadSessionV2Page(client, session, 200, next.cursor, abort.signal)
              result.items.forEach((item) => {
                if (result.projectedIDs.has(item.info.id) || !projected.has(item.info.id))
                  messages.set(item.info.id, item)
              })
              result.projectedIDs.forEach((id) => projected.add(id))
              if (result.cursor && seen.has(result.cursor)) throw new Error("Message history cursor did not advance")
              if (result.cursor) seen.add(result.cursor)
              next.cursor = result.cursor
            } while (next.cursor && !abort.signal.aborted)
            history.push({ session, messages: [...messages.values()] })
            if (current() && !abort.signal.aborted) setState("loaded", history.length)
          }
        }),
      )
      if (current() && !abort.signal.aborted) setState("history", history)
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
  createEffect(() => {
    if (!props.current()) {
      control.abort.abort()
      modal.close()
    }
  })
  const stats = createMemo(() => aggregateStats(state.history, state.range))
  const all = createMemo(() => aggregateStats(state.history, "all"))
  const number = (value: number) => value.toLocaleString()
  return (
    <Dialog title={language.t("web.stats.title")} size="large">
      <div class="web-workflows" data-component="web-stats">
        <Show when={state.loading}>
          <p role="status">
            {language.t("common.loading")} {state.loaded}/{state.total}
          </p>
        </Show>
        <Show when={state.error}>
          <p role="alert">{state.error}</p>
          <button onClick={() => void read()}>{language.t("web.settings.retry")}</button>
        </Show>
        <Show when={!state.loading && !state.error}>
          <div role="group" aria-label={language.t("web.stats.range")} class="flex flex-wrap gap-2">
            <For each={["7d", "30d", "all"] as const}>
              {(range) => (
                <button aria-pressed={state.range === range} onClick={() => setState("range", range)}>
                  {language.t(`web.stats.${range}`)}
                </button>
              )}
            </For>
          </div>
          <div role="group" aria-label={language.t("web.stats.view")} class="flex gap-2">
            <For each={["overview", "models"] as const}>
              {(tab) => (
                <button aria-pressed={state.tab === tab} onClick={() => setState("tab", tab)}>
                  {language.t(`web.stats.${tab}`)}
                </button>
              )}
            </For>
          </div>
          <Show when={state.tab === "overview"}>
            <dl class="grid grid-cols-2 gap-3">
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
            <h3>{language.t("web.stats.activity")}</h3>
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
          </Show>
          <Show when={state.tab === "models"}>
            <p class="text-text-weak">{language.t("web.stats.recorded")}</p>
            <div data-scrollable tabIndex={0} class="max-h-80 overflow-auto">
              <table class="w-full text-left text-12-regular">
                <thead>
                  <tr>
                    <For each={["model", "input", "output", "cacheRead", "cacheWrite", "cost"] as const}>
                      {(key) => <th class="px-2 py-2">{language.t(`web.stats.${key}`)}</th>}
                    </For>
                  </tr>
                </thead>
                <tbody>
                  <For
                    each={Object.entries(stats().modelUsage).toSorted((a, b) => b[1].outputTokens - a[1].outputTokens)}
                  >
                    {([model, usage]) => (
                      <tr>
                        <td class="px-2 py-2">{model}</td>
                        <td class="px-2">{formatContextTokens(usage.inputTokens)}</td>
                        <td class="px-2">{formatContextTokens(usage.outputTokens)}</td>
                        <td class="px-2">{formatContextTokens(usage.cacheReadInputTokens)}</td>
                        <td class="px-2">{formatContextTokens(usage.cacheCreationInputTokens)}</td>
                        <td class="px-2">${usage.costUSD.toFixed(4)}</td>
                      </tr>
                    )}
                  </For>
                </tbody>
              </table>
            </div>
          </Show>
        </Show>
      </div>
    </Dialog>
  )
}
