import { WebLoading } from "@/components/web-loading"
import { createEffect, createMemo, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useQuery } from "@tanstack/solid-query"
import { useLocation, useNavigate } from "@solidjs/router"
import type { AgentViewInfo } from "@stodex-ai/sdk/v2"
import { useGlobal } from "@/context/global"
import { ServerConnection } from "@/context/server"
import { useLanguage } from "@/context/language"
import { useTabs } from "@/context/tabs"
import { sessionHref } from "@/utils/session-route"
import { WebAgentAvatar } from "./web-agent-avatar"
import "./web-agents.css"

// CodeBuddy 2.155.0 index-C8TWZ3fZ.js: U$ (list), bY (row), E$ (menu), C$ (time).
// The host boundary is Stodex AgentView; selecting a row opens its durable Session.
export function WebAgents(props: {
  connection: ServerConnection.Any | undefined
  mainHref?: string
  visible: boolean
  onNavigate: () => void
}) {
  const global = useGlobal()
  const language = useLanguage()
  const tabs = useTabs()
  const navigate = useNavigate()
  const location = useLocation()
  const context = createMemo(() => props.connection && global.ensureServerCtx(props.connection))
  const [state, setState] = createStore({ search: "", searching: false, menu: "", stopping: "", error: "" })
  const list = useQuery(() => ({
    queryKey: [context()?.sdk.scope, "web-agent-view"],
    enabled: props.visible && !!context(),
    queryFn: async () => {
      const result = await context()!.sdk.client.v2.agentView.list({ throwOnError: true })
      return result.data?.data ?? []
    },
    refetchInterval: props.visible ? 3000 : false,
    retry: false,
  }))
  const selected = createMemo(() => list.data?.find((item) => location.pathname.endsWith(`/session/${item.sessionID}`)))
  const detail = useQuery(() => ({
    queryKey: [context()?.sdk.scope, "web-agent-view-detail", selected()?.sessionID],
    enabled: props.visible && !!context() && !!selected(),
    queryFn: async () => {
      const client = context()!.sdk.client.v2.agentView
      const sessionID = selected()!.sessionID
      const [status, peek] = await Promise.all([
        client.status({ sessionID }, { throwOnError: true }),
        client.peek({ sessionID }, { throwOnError: true }),
      ])
      return { info: status.data?.data, peek: peek.data?.data }
    },
    refetchInterval: props.visible ? 3000 : false,
    retry: false,
  }))
  const timestamp = (value: AgentViewInfo["createdAt"]) =>
    typeof value === "number" && Number.isFinite(value) ? value : 0
  const items = createMemo(() => {
    const query = state.search.trim().toLocaleLowerCase()
    return (list.data ?? [])
      .map((item) => (detail.data?.info?.sessionID === item.sessionID ? detail.data.info : item))
      .filter((item) => !query || `${item.title}\n${item.directory}`.toLocaleLowerCase().includes(query))
      .toSorted((a, b) => Number(b.pinned) - Number(a.pinned) || timestamp(b.createdAt) - timestamp(a.createdAt))
  })
  const label = (status: AgentViewInfo["status"]) => language.t(`web.agents.state.${status}`)
  const settled = (item: AgentViewInfo) => ["completed", "failed", "stopped"].includes(item.status)
  const time = (input: AgentViewInfo["createdAt"]) => {
    const value = timestamp(input)
    if (value <= 0) return ""
    const date = new Date(value < 1e12 ? value * 1000 : value)
    if (!Number.isFinite(date.getTime())) return ""
    const now = new Date()
    if (date.toDateString() === now.toDateString())
      return date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false })
    return date.toLocaleDateString(undefined, {
      month: "numeric",
      day: "numeric",
      ...(date.getFullYear() === now.getFullYear() ? {} : { year: "2-digit" as const }),
    })
  }
  const select = (item: AgentViewInfo) => {
    const connection = props.connection
    if (!connection) return
    const key = ServerConnection.key(connection)
    tabs.addSessionTab({ server: key, sessionId: item.sessionID })
    navigate(sessionHref(key, item.sessionID))
    const target = context()
    void target?.sync.session.sync(item.sessionID, { force: true }).catch((error: unknown) => {
      if (context() !== target || !location.pathname.endsWith(`/session/${item.sessionID}`)) return
      setState("error", error instanceof Error ? error.message : String(error))
    })
    setState("menu", "")
    props.onNavigate()
  }
  const stop = async (item: AgentViewInfo) => {
    const owner = context()
    if (!owner || state.stopping) return
    setState({ menu: "", stopping: item.sessionID, error: "" })
    await owner.sdk.client.v2.agentView
      .stop({ sessionID: item.sessionID }, { throwOnError: true })
      .then(async () => {
        if (context() !== owner) return
        await list.refetch()
        if (selected()?.sessionID === item.sessionID) await detail.refetch()
      })
      .catch((error: unknown) => {
        if (context() === owner)
          setState("error", error instanceof Error ? error.message : language.t("common.requestFailed"))
      })
      .finally(() => {
        if (context() === owner) setState("stopping", "")
      })
  }
  createEffect(() => {
    context()?.sdk.scope
    setState({ search: "", searching: false, menu: "", stopping: "", error: "" })
  })
  createEffect(() => {
    if (!state.menu) return
    const close = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest(".web-agent-menu, .web-agent-more")) return
      setState("menu", "")
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.preventDefault()
      setState("menu", "")
    }
    document.addEventListener("pointerdown", close)
    document.addEventListener("keydown", escape)
    onCleanup(() => {
      document.removeEventListener("pointerdown", close)
      document.removeEventListener("keydown", escape)
    })
  })
  const failure = () => state.error || (list.error || detail.error ? language.t("web.agents.loadFailed") : "")
  return (
    <section class="web-agents" aria-label={language.t("web.agents.title")}>
      <div class="web-agents-heading">
        <Show
          when={state.searching}
          fallback={
            <>
              <strong>Stodex</strong>
              <button
                type="button"
                aria-label={language.t("web.agents.search")}
                onClick={() => setState("searching", true)}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">
                  <circle cx="10.5" cy="10.5" r="7" />
                  <path d="m16 16 5 5" />
                </svg>
              </button>
            </>
          }
        >
          <input
            autofocus
            value={state.search}
            placeholder={language.t("web.agents.search")}
            aria-label={language.t("web.agents.search")}
            onInput={(event) => setState("search", event.currentTarget.value)}
          />
          <button
            type="button"
            aria-label={language.t("common.close")}
            onClick={() => setState({ search: "", searching: false })}
          >
            ×
          </button>
        </Show>
      </div>
      <Show when={failure()}>
        <div class="web-agents-error" role="alert">
          <span>{failure()}</span>
          <button
            type="button"
            disabled={list.isFetching}
            onClick={() => {
              setState("error", "")
              void list.refetch()
              if (selected()) void detail.refetch()
            }}
          >
            {language.t("web.settings.retry")}
          </button>
        </div>
      </Show>
      <div class="web-agents-list">
        <Show when={props.mainHref}>
          <button
            type="button"
            class="web-agent-main"
            aria-current={location.pathname === props.mainHref ? "page" : undefined}
            onClick={() => {
              navigate(props.mainHref!)
              props.onNavigate()
            }}
          >
            <WebAgentAvatar seed="main" primary />
            <span>{language.t("web.agents.main")}</span>
          </button>
        </Show>
        <Show when={list.isPending}>
          <p class="web-agents-empty">
            <WebLoading fill />
          </p>
        </Show>
        <Show when={!list.isPending && !list.error && items().length === 0}>
          <p class="web-agents-empty">{language.t(state.search.trim() ? "web.agents.noMatch" : "web.agents.empty")}</p>
        </Show>
        <For each={items()}>
          {(item) => {
            const active = () => selected()?.sessionID === item.sessionID
            const preview = () => item.error || item.preview || label(item.status)
            const peek = () => (active() ? detail.data?.peek?.text : undefined)
            return (
              <div
                role="button"
                tabIndex={0}
                class="web-agent-row"
                data-agent-job-id={item.sessionID}
                data-agent-status={item.status}
                aria-current={active() || undefined}
                aria-label={`${item.title} — ${label(item.status)}`}
                onClick={() => select(item)}
                onKeyDown={(event) => {
                  if (event.target !== event.currentTarget || !["Enter", " "].includes(event.key)) return
                  event.preventDefault()
                  select(item)
                }}
                onContextMenu={(event) => {
                  event.preventDefault()
                  setState("menu", item.sessionID)
                }}
              >
                <WebAgentAvatar seed={item.sessionID} status={item.status} />
                <div class="web-agent-copy">
                  <div class="web-agent-title-line">
                    <span class="web-agent-title" title={`${item.title} · ${item.directory}`}>
                      {item.title}
                    </span>
                    <time>{time(item.createdAt)}</time>
                  </div>
                  <div class="web-agent-preview" title={peek() || preview()}>
                    {preview()}
                  </div>
                </div>
                <button
                  type="button"
                  class="web-agent-more"
                  aria-label={language.t("web.agents.more")}
                  onClick={(event) => {
                    event.stopPropagation()
                    setState("menu", state.menu === item.sessionID ? "" : item.sessionID)
                  }}
                >
                  ···
                </button>
                <Show when={state.menu === item.sessionID}>
                  <div class="web-agent-menu" role="menu" onClick={(event) => event.stopPropagation()}>
                    <Show when={!settled(item)} fallback={<span>{label(item.status)}</span>}>
                      <button type="button" role="menuitem" disabled={!!state.stopping} onClick={() => void stop(item)}>
                        {language.t("web.agents.stop")}
                      </button>
                    </Show>
                  </div>
                </Show>
              </div>
            )
          }}
        </For>
      </div>
    </section>
  )
}
