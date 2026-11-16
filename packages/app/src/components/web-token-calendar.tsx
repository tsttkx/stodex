import { createEffect, createMemo, createSignal, createUniqueId, For, on, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Portal } from "solid-js/web"
import { Popper } from "@kobalte/core/popper"
import { useLanguage } from "@/context/language"
import { formatUsageTokens } from "@/utils/web-context-format"
import type { WebStats } from "@/utils/web-stats"

const modes = ["daily", "weekly", "cumulative"] as const
type CalendarMode = (typeof modes)[number]
const key = (d: Date) =>
  [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-")
const offset = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, 12)

export function WebTokenCalendar(props: { stats: WebStats }) {
  const lang = useLanguage()
  const today = new Date()
  const [state, set] = createStore({
    year: today.getFullYear(),
    mode: "daily" as CalendarMode,
    picked: "",
    hover: "",
    anchor: undefined as HTMLButtonElement | undefined,
    focus: "",
  })
  const tokens = (count: number) => formatUsageTokens(count, lang.intl())
  const tooltipID = createUniqueId()
  const [tooltip, setTooltip] = createSignal<HTMLDivElement>()
  const dateFormat = createMemo(() => new Intl.DateTimeFormat(lang.intl(), { dateStyle: "long" }))
  const daily = createMemo(() => new Map(props.stats.dailyModelTokens.map((row) => [row.date, row.tokensByModel])))
  const activity = createMemo(() => new Map(props.stats.dailyActivity.map((row) => [row.date, row])))
  const metrics = createMemo(() => {
    const days = props.stats.dailyModelTokens.map((day) => Object.values(day.tokensByModel).reduce((a, b) => a + b, 0))
    const min = Math.round((props.stats.longestSession?.duration ?? 0) / 60000)
    const time = new Intl.NumberFormat(lang.intl(), {
      style: "unit",
      unit: min >= 60 ? "hour" : "minute",
      unitDisplay: "short",
      maximumFractionDigits: 1,
    })
    return [
      [lang.t("web.activity.total"), tokens(days.reduce((a, b) => a + b, 0))],
      [lang.t("web.activity.peak"), tokens(days.reduce((a, b) => Math.max(a, b), 0))],
      [lang.t("web.activity.span"), props.stats.longestSession ? time.format(min >= 60 ? min / 60 : min) : "—"],
      [lang.t("web.stats.longestStreak"), String(props.stats.streaks.longestStreak)],
      [lang.t("web.stats.currentStreak"), String(props.stats.streaks.currentStreak)],
    ]
  })
  const calendar = createMemo(() => {
    const rolling = state.year === today.getFullYear()
    const start = rolling
      ? offset(new Date(state.year - 1, today.getMonth(), today.getDate(), 12), 1)
      : new Date(state.year, 0, 1, 12)
    const monday = offset(start, -((start.getDay() + 6) % 7))
    const end = rolling ? offset(today, 0) : new Date(state.year, 11, 31, 12)
    const count = Math.ceil((Math.round((+end - +monday) / 86400000) + 1) / 7)
    const month = new Intl.DateTimeFormat(lang.intl(), { month: "short" })
    let sum = 0
    return Array.from({ length: count }, (_, w) => {
      const days = Array.from({ length: 7 }, (_, d) => {
        const date = offset(monday, w * 7 + d)
        const id = key(date)
        const valid = date >= start && date <= end
        const models = valid ? daily().get(id) : undefined
        const amount = Object.values(models ?? {}).reduce((a, b) => a + b, 0)
        if (valid) sum += amount
        const day = valid ? activity().get(id) : undefined
        return {
          id,
          end: undefined as string | undefined,
          date,
          valid,
          amount,
          sum,
          messages: day?.messageCount ?? 0,
          models: models ?? {},
        }
      })
      const valid = days.filter((d) => d.valid)
      const models: Record<string, number> = {}
      valid.forEach((d) =>
        Object.entries(d.models).forEach(([model, n]) => {
          models[model] = (models[model] ?? 0) + n
        }),
      )
      const first = valid[0]
      const last = valid.at(-1)
      const monthStart = days.find((d) => d.date.getDate() === 1 && d.valid)
      return {
        days,
        label: monthStart ? month.format(monthStart.date) : "",
        week: {
          date: first?.date ?? days[0].date,
          id: first?.id ?? days[0].id,
          end: last?.id,
          valid: !!first,
          amount: valid.reduce((a, d) => a + d.amount, 0),
          sum: last?.sum ?? 0,
          models,
          messages: valid.reduce((a, d) => a + d.messages, 0),
        },
      }
    })
  })
  const cells = createMemo(() => calendar().flatMap((w) => (state.mode === "weekly" ? [w.week] : w.days)))
  const value = (d: ReturnType<typeof cells>[number]) => (state.mode === "cumulative" ? d.sum : d.amount)
  const max = createMemo(() => cells().reduce((m, d) => Math.max(m, value(d)), 0))
  const selected = createMemo(
    () =>
      cells().find((d) => d.valid && d.id === (state.hover || state.picked)) ??
      cells().findLast((d) => d.valid && d.amount > 0) ??
      cells().findLast((d) => d.valid),
  )
  let strip!: HTMLDivElement
  createEffect(
    on([() => state.year, () => state.mode], () => {
      set({ picked: "", hover: "", focus: "", anchor: undefined })
      queueMicrotask(() => {
        if (strip) strip.scrollLeft = strip.scrollWidth
      })
    }),
  )
  return (
    <>
      <dl class="activity-kpis">
        <For each={metrics()}>
          {([label, n]) => (
            <div>
              <dt>{label}</dt>
              <dd>{n}</dd>
            </div>
          )}
        </For>
      </dl>
      <section class="activity-calendar">
        <header class="activity-section-heading">
          <h2>{lang.t("web.activity.tokens")}</h2>
          <div class="activity-segment" role="group" aria-label={lang.t("web.activity.tokens")}>
            <For each={modes}>
              {(mode) => (
                <button aria-pressed={state.mode === mode} onClick={() => set("mode", mode)}>
                  {lang.t(`web.activity.${mode}`)}
                </button>
              )}
            </For>
          </div>
        </header>
        <div class="calendar-controls">
          <select
            aria-label={lang.t("web.activity.year")}
            value={state.year}
            onChange={(e) => set("year", Number(e.currentTarget.value))}
          >
            <For
              each={Array.from(
                {
                  length: Math.max(
                    1,
                    today.getFullYear() - Number(props.stats.firstSessionDate?.slice(0, 4) ?? today.getFullYear()) + 1,
                  ),
                },
                (_, n) => today.getFullYear() - n,
              )}
            >
              {(year) => (
                <option value={year}>{year === today.getFullYear() ? lang.t("web.activity.lastYear") : year}</option>
              )}
            </For>
          </select>
          <div class="calendar-legend">
            {lang.t("web.activity.less")}
            <For each={[0, 1, 2, 3, 4]}>{(n) => <i data-level={n} />}</For>
            {lang.t("web.activity.more")}
          </div>
        </div>
        <div class="calendar-strip" ref={strip}>
          <div class="calendar-weeks" style={{ "--weeks": calendar().length }}>
            <For each={calendar()}>
              {(week) => (
                <div class="calendar-week">
                  <span class="calendar-month">{week.label}</span>
                  <For each={state.mode === "weekly" ? [week.week] : week.days}>
                    {(d) => {
                      const label = () =>
                        `${d.id}${"end" in d && d.end && d.end !== d.id ? " – " + d.end : ""} · ${tokens(value(d))} Token`
                      return (
                        <button
                          type="button"
                          class="calendar-cell"
                          data-weekly={state.mode === "weekly"}
                          disabled={!d.valid}
                          data-level={
                            value(d) ? Math.min(4, Math.max(1, Math.ceil(Math.sqrt(value(d) / max()) * 4))) : 0
                          }
                          aria-label={label()}
                          aria-describedby={state.hover === d.id ? tooltipID : undefined}
                          aria-pressed={d.valid && state.picked === d.id}
                          tabIndex={d.valid && d.id === (state.focus || selected()?.id) ? 0 : -1}
                          onPointerEnter={(e) => d.valid && e.pointerType !== "touch" && set({ hover: d.id, anchor: e.currentTarget })}
                          onPointerLeave={(e) => state.anchor === e.currentTarget && set({ hover: "", anchor: undefined })}
                          onFocus={(e) => set({ focus: d.id, hover: d.id, anchor: e.currentTarget })}
                          onBlur={(e) => state.anchor === e.currentTarget && set({ hover: "", anchor: undefined })}
                          onClick={() => set({ picked: d.id, focus: d.id })}
                          onKeyDown={(e) => {
                            if (e.key === "Escape" && state.anchor) {
                              e.preventDefault()
                              set({ hover: "", anchor: undefined })
                              return
                            }
                            const step = {
                              ArrowLeft: state.mode === "weekly" ? -1 : -7,
                              ArrowRight: state.mode === "weekly" ? 1 : 7,
                              ArrowUp: -1,
                              ArrowDown: 1,
                            }[e.key]
                            if (!step) return
                            e.preventDefault()
                            const buttons = Array.from(
                              strip.querySelectorAll<HTMLButtonElement>(".calendar-cell:not(:disabled)"),
                            )
                            buttons[
                              Math.min(buttons.length - 1, Math.max(0, buttons.indexOf(e.currentTarget) + step))
                            ]?.focus()
                          }}
                        />
                      )
                    }}
                  </For>
                </div>
              )}
            </For>
          </div>
        </div>
        <Show when={state.anchor && selected()}>
          {(day) => (
            <Popper anchorRef={() => state.anchor} contentRef={tooltip} placement="top" gutter={4} overflowPadding={8} hideWhenDetached>
              <Portal>
                <Popper.Positioner style={{ "pointer-events": "none" }}>
                  <div ref={setTooltip} id={tooltipID} role="tooltip" class="calendar-tooltip">
                    <div>{day().end && day().end !== day().id
                      ? dateFormat().formatRange(day().date, new Date(day().end + "T12:00:00"))
                      : dateFormat().format(day().date)}</div>
                    <div>{tokens(value(day()))} tokens · {lang.t("web.activity.messageCount", { count: day().messages })}</div>
                  </div>
                </Popper.Positioner>
              </Portal>
            </Popper>
          )}
        </Show>
        <Show when={selected()}>
          {(d) => (
            <div class="calendar-detail">
              <div>
                <strong>
                  {d().id}
                  {state.mode === "weekly" ? " – " + calendar().find((w) => w.week.id === d().id)?.week.end : ""}
                </strong>
                <span>
                  {tokens(value(d()))} Token ·{" "}
                  {lang.t("web.activity.messageCount", { count: d().messages })}
                </span>
              </div>
              <Show when={state.picked === d().id && state.mode !== "cumulative"}>
                <For each={Object.entries(d().models).sort((a, b) => b[1] - a[1])}>
                  {([model, n]) => (
                    <div>
                      <span>{model}</span>
                      <span>{tokens(n)}</span>
                    </div>
                  )}
                </For>
              </Show>
            </div>
          )}
        </Show>
      </section>
    </>
  )
}
