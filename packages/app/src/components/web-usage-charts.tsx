import { createMemo, For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/context/language"
import { formatUsageTokens } from "@/utils/web-context-format"
import type { WebStats } from "@/utils/web-stats"
import { usageTrend } from "@/utils/web-usage-trend"
import "./web-usage-charts.css"

const series = [
  { key: "input", label: "web.stats.input", color: "#3982e8" },
  { key: "output", label: "web.stats.output", color: "#119d77" },
  { key: "write", label: "web.stats.cacheWrite", color: "#e29728" },
  { key: "read", label: "web.stats.cacheRead", color: "#00a7bd" },
  { key: "hit", label: "web.stats.hit", color: "#9465da" },
] as const

export function TokenTrend(props: { stats: WebStats; period: { start: string; end: string } }) {
  const lang = useLanguage()
  const [state, set] = createStore({ index: -1 })
  const chart = createMemo(() => usageTrend(props.stats.hourlyUsage, props.period))
  const points = () => chart().points
  const maximum = createMemo(() => {
    const top = points().reduce((max, p) => Math.max(max, p.input, p.output, p.read, p.write), 1)
    const scale = 10 ** Math.floor(Math.log10(top))
    return Math.ceil(top / scale) * scale
  })
  const x = (i: number) => (points().length === 1 ? 0.5 : i / (points().length - 1))
  const dateLabel = (time: number, full = false) =>
    new Date(time).toLocaleString(
      lang.intl(),
      chart().hourly
        ? {
            ...(full ? ({ month: "short", day: "numeric" } as const) : {}),
            hour: "2-digit",
            minute: "2-digit",
            hourCycle: "h23",
          }
        : {
            year: full || chart().monthly ? "numeric" : undefined,
            month: "numeric",
            day: chart().monthly ? undefined : "numeric",
          },
    )
  const selected = () => points()[state.index]
  const tokens = (n: number) => formatUsageTokens(n, lang.intl())
  const label = (value: number | undefined, key: (typeof series)[number]["key"]) =>
    value === undefined ? "—" : key === "hit" ? `${Number((value * 100).toFixed(1))}%` : tokens(value)
  const lines = createMemo(() =>
    series.map((s) => {
      let connected = false
      const path = points()
        .map((p, i) => {
          const value = p[s.key]
          if (value === undefined) {
            return ""
          }
          const command = connected ? "L" : "M"
          connected = true
          return `${command}${(x(i) * 1000).toFixed(2)},${(100 - (100 * value) / (s.key === "hit" ? 1 : maximum())).toFixed(2)}`
        })
        .join(" ")
      return { ...s, path }
    }),
  )
  return (
    <section class="usage-chart" aria-label={lang.t("web.stats.trend")}>
      <header class="usage-trend-heading">
        <h2>{lang.t("web.stats.trend")}</h2>
        <span>
          {props.period.start} – {props.period.end}
        </span>
      </header>
      <Show when={props.stats.hourlyUsage.size} fallback={<p class="usage-empty">{lang.t("web.stats.noUsage")}</p>}>
        <div class="usage-legend">
          <For each={series}>
            {(s) => (
              <span>
                <i data-series={s.key} style={{ color: s.color }} />
                {lang.t(s.label)}
              </span>
            )}
          </For>
        </div>
        <div class="usage-plot-layout">
          <div class="usage-axis">
            <For each={[1, 0.75, 0.5, 0.25, 0]}>{(n) => <span>{tokens(maximum() * n)}</span>}</For>
          </div>
          <div
            class="usage-plot"
            role="slider"
            tabIndex={0}
            aria-label={lang.t("web.stats.trend")}
            aria-valuemin={0}
            aria-valuemax={points().length - 1}
            aria-valuenow={Math.max(0, state.index)}
            aria-valuetext={
              selected() &&
              [
                dateLabel(selected().time, true),
                ...series.map((s) => lang.t(s.label) + " " + label(selected()[s.key], s.key)),
              ].join(", ")
            }
            onPointerMove={(e) => {
              const rect = e.currentTarget.getBoundingClientRect()
              set(
                "index",
                Math.round(Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) * (points().length - 1)),
              )
            }}
            onPointerLeave={() => set("index", -1)}
            onFocus={() => set("index", 0)}
            onBlur={() => set("index", -1)}
            onKeyDown={(e) => {
              const steps: Record<string, number> = {
                ArrowLeft: state.index - 1,
                ArrowRight: state.index + 1,
                Home: 0,
                End: points().length - 1,
              }
              if (!(e.key in steps)) return
              e.preventDefault()
              set("index", Math.max(0, Math.min(points().length - 1, steps[e.key])))
            }}
          >
            <svg viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
              <path d={lines()[3].path + " L1000,100 L0,100 Z"} fill={series[3].color} fill-opacity=".09" />
              <For each={lines()}>
                {(s) => (
                  <path
                    d={s.path}
                    fill="none"
                    stroke={s.color}
                    stroke-width="2"
                    stroke-dasharray={s.key === "hit" ? "4 4" : undefined}
                    vector-effect="non-scaling-stroke"
                  />
                )}
              </For>
            </svg>
            <For each={points()}>
              {(p, i) => (
                <Show when={p.hit !== undefined}>
                  <i class="usage-hit-dot" style={{ left: x(i()) * 100 + "%", top: (1 - (p.hit ?? 0)) * 100 + "%" }} />
                </Show>
              )}
            </For>
            <Show when={selected()}>
              {(p) => (
                <>
                  <i class="usage-crosshair" style={{ left: x(state.index) * 100 + "%" }} />
                  <div
                    class="usage-tip"
                    style={
                      x(state.index) < 0.5
                        ? { left: x(state.index) * 100 + "%" }
                        : { right: (1 - x(state.index)) * 100 + "%" }
                    }
                  >
                    <strong>{dateLabel(p().time, true)}</strong>
                    <For each={series}>
                      {(s) => (
                        <div>
                          <span>
                            <i style={{ background: s.color }} />
                            {lang.t(s.label)}
                          </span>
                          <b>{label(p()[s.key], s.key)}</b>
                        </div>
                      )}
                    </For>
                    <Show when={p().priced}>
                      <div class="usage-tip-cost">
                        {lang.t("web.stats.cost")}
                        <b>${p().cost.toFixed(4)}</b>
                      </div>
                    </Show>
                  </div>
                </>
              )}
            </Show>
          </div>
          <div class="usage-axis usage-axis-rate">
            <For each={[100, 75, 50, 25, 0]}>{(n) => <span>{n}%</span>}</For>
          </div>
          <div class="usage-time-labels">
            <For
              each={Array.from(
                new Set(Array.from({ length: 5 }, (_, i) => Math.round(((points().length - 1) * i) / 4))),
              )}
            >
              {(i) => <span>{dateLabel(points()[i].time)}</span>}
            </For>
          </div>
        </div>
      </Show>
    </section>
  )
}

const colors = [
  "#3b82f6",
  "#10b981",
  "#f59e0b",
  "#f26363",
  "#8b65d9",
  "#13a8bd",
  "#d978ad",
  "#82909f",
  "#6671c9",
  "#7daf6b",
  "#c68860",
  "#58a2b1",
]

export function ModelDistribution(props: { stats: WebStats }) {
  const lang = useLanguage()
  const [state, set] = createStore({ metric: "tokens" as "tokens" | "cost", hover: "", expanded: "" })
  const tokens = (n: number) => formatUsageTokens(n, lang.intl())
  const currency = (n: number) => "$" + n.toFixed(4)
  const chart = createMemo(() => {
    const rows = Object.entries(props.stats.modelUsage)
      .map(([name, usage]) => ({
        name,
        usage,
        tokens: usage.inputTokens + usage.outputTokens,
        cost: usage.costUSD,
      }))
      .sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name))
      .map((row, i) => ({ ...row, color: colors[i % colors.length] }))
      .sort((a, b) => b[state.metric] - a[state.metric])
    const total = rows.reduce((sum, row) => sum + row[state.metric], 0)
    let end = 0
    const slices = rows.map((row) => {
      const start = end
      end += total ? row[state.metric] / total : 0
      return { ...row, start, end }
    })
    return {
      total,
      slices,
      gradient: total
        ? `conic-gradient(${slices.map((s) => `${s.color} ${100 * s.start}% ${100 * s.end}%`).join(",")})`
        : "var(--border-weaker-base)",
    }
  })
  const active = () => chart().slices.find((row) => row.name === state.hover)
  return (
    <section class="usage-chart usage-models" aria-label={lang.t("web.stats.distribution")}>
      <header class="activity-section-heading">
        <h2>{lang.t("web.stats.distribution")}</h2>
        <div class="activity-segment">
          <For each={["tokens", "cost"] as const}>
            {(metric) => (
              <button aria-pressed={state.metric === metric} onClick={() => set({ metric, hover: "" })}>
                {lang.t(metric === "tokens" ? "web.stats.byTokens" : "web.stats.byCost")}
              </button>
            )}
          </For>
        </div>
      </header>
      <Show when={chart().slices.length} fallback={<p class="usage-empty">{lang.t("web.stats.noUsage")}</p>}>
        <div class="usage-distribution">
          <div
            class="usage-donut"
            style={{ background: chart().gradient }}
            aria-hidden="true"
            onPointerLeave={() => set("hover", "")}
            onPointerMove={(e) => {
              const r = e.currentTarget.getBoundingClientRect()
              const dx = (e.clientX - r.left) / r.width - 0.5,
                dy = (e.clientY - r.top) / r.height - 0.5
              const angle = (Math.atan2(dx, -dy) / (2 * Math.PI) + 1) % 1
              const distance = Math.hypot(dx, dy)
              set(
                "hover",
                distance >= 0.32 && distance <= 0.5 ? (chart().slices.find((s) => angle < s.end)?.name ?? "") : "",
              )
            }}
          >
            <div>
              <strong>
                {active() && chart().total
                  ? Math.round((100 * active()![state.metric]) / chart().total) + "%"
                  : state.metric === "tokens"
                    ? tokens(chart().total)
                    : currency(chart().total)}
              </strong>
              <span>{active()?.name ?? (state.metric === "tokens" ? "Token" : "USD")}</span>
            </div>
          </div>
          <div class="usage-model-table">
            <table>
              <thead>
                <tr>
                  <th>{lang.t("web.stats.model")}</th>
                  <th>{lang.t("web.stats.requests")}</th>
                  <th title={lang.t("web.stats.tokenTotal")}>Token</th>
                  <th>{lang.t("web.stats.cost")}</th>
                </tr>
              </thead>
              <tbody>
                <For each={chart().slices}>
                  {(s) => (
                    <>
                      <tr
                        data-highlight={state.hover === s.name}
                        onPointerEnter={() => set("hover", s.name)}
                        onPointerLeave={() => set("hover", "")}
                      >
                        <td>
                          <button
                            aria-expanded={state.expanded === s.name}
                            onFocus={() => set("hover", s.name)}
                            onBlur={() => set("hover", "")}
                            onClick={() => set("expanded", state.expanded === s.name ? "" : s.name)}
                          >
                            <i style={{ background: s.color }} />
                            <span>{s.name}</span>
                          </button>
                        </td>
                        <td>{s.usage.requests.toLocaleString(lang.intl())}</td>
                        <td>{tokens(s.tokens)}</td>
                        <td>{s.usage.priced ? currency(s.cost) : "—"}</td>
                      </tr>
                      <Show when={state.expanded === s.name}>
                        <tr>
                          <td colSpan={4}>
                            <dl class="usage-model-detail">
                              <For
                                each={series
                                  .slice(0, 4)
                                  .map((key, i) => [
                                    lang.t(key.label),
                                    tokens(
                                      [
                                        s.usage.inputTokens,
                                        s.usage.outputTokens,
                                        s.usage.cacheCreationInputTokens,
                                        s.usage.cacheReadInputTokens,
                                      ][i],
                                    ),
                                  ])}
                              >
                                {(pair) => (
                                  <div>
                                    <dt>{pair[0]}</dt>
                                    <dd>{pair[1]}</dd>
                                  </div>
                                )}
                              </For>
                            </dl>
                          </td>
                        </tr>
                      </Show>
                    </>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </div>
      </Show>
    </section>
  )
}
