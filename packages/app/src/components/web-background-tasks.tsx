import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { createEffect, createMemo, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Icon } from "@stodex-ai/ui/icon"
import { useQuery } from "@tanstack/solid-query"
import { useNavigate } from "@solidjs/router"
import type { ServerSDK } from "@/context/server-sdk"
import type { DirectorySDK } from "@/context/sdk"
import type { ServerSync } from "@/context/server-sync"
import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { ServerConnection } from "@/context/server"
import { useTabs } from "@/context/tabs"
import { sessionHref } from "@/utils/session-route"
import { formatServerError } from "@/utils/server-errors"
import { subagentStatus } from "@/utils/web-subagents"
import { createWebWorkflowQuery } from "./web-workflow-card"
import { WebSessionCardIcon } from "./web-session-card-icon"
import { WebLoading } from "./web-loading"
import type { ActivityPage } from "./web-activity-center"

type TaskRow = {
  id: string
  kind: "session" | "terminal" | "subagents" | "workflow"
  title: string
  context: string
  status: string
  group: "attention" | "running" | "done"
  started: number
  ended?: number
  failed?: boolean
  open?: () => void
  stop?: () => Promise<unknown>
}

export default function BackgroundTasks(props: {
  server: ServerSDK
  sync: ServerSync
  connection: ServerConnection.Any
  sdk?: DirectorySDK
  sessionID?: string
  scoped: boolean
  onPage: (page: ActivityPage) => void
  onClose: () => void
}) {
  const lang = useLanguage()
  const tabs = useTabs()
  const navigate = useNavigate()
  const [state, set] = createStore({ query: "" })
  const list = useQuery(() => ({
    queryKey: [props.server.scope, "web-agent-view"],
    enabled: !props.scoped,
    queryFn: async ({ signal }) =>
      (await props.server.client.v2.agentView.list({ signal, throwOnError: true })).data.data,
    refetchInterval: props.scoped ? false : 5000,
    retry: false,
  }))
  const open = (id: string) => {
    const server = ServerConnection.key(props.connection)
    tabs.addSessionTab({ server, sessionId: id })
    props.onClose()
    navigate(sessionHref(server, id))
  }
  const rows = createMemo<TaskRow[]>(() =>
    (list.isSuccess ? list.data : []).map((item) => {
      const ended = ["completed", "failed", "stopped"].includes(item.status)
      return {
        id: item.sessionID,
        kind: "session",
        title: item.title,
        context: item.directory,
        status: lang.t(`web.agents.state.${item.status}`),
        group: item.status === "needs_input" ? "attention" : ended ? "done" : "running",
        started: Number(item.createdAt),
        ended: ended ? Number(item.updatedAt) : undefined,
        failed: item.status === "failed",
        open: () => open(item.sessionID),
        stop: ended
          ? undefined
          : async () => {
              await props.server.client.v2.agentView.stop({ sessionID: item.sessionID }, { throwOnError: true })
              await list.refetch()
            },
      }
    }),
  )
  return (
    <>
      <div class="activity-task-controls">
        <div class="activity-segment" role="group" aria-label={lang.t("web.activity.scope")}>
          <button aria-pressed={!props.scoped} onClick={() => props.onPage("tasks")}>
            {lang.t("web.activity.backgroundSessions")}
          </button>
          <button
            disabled={!props.sessionID || !props.sdk}
            aria-pressed={props.scoped}
            onClick={() => props.onPage("session-tasks")}
          >
            {lang.t("web.activity.thisSession")}
          </button>
        </div>
        <label class="activity-task-search">
          <Icon name="magnifying-glass" size="small" />
          <input
            type="search"
            value={state.query}
            onInput={(e) => set("query", e.currentTarget.value)}
            placeholder={lang.t("web.activity.search")}
            aria-label={lang.t("web.activity.search")}
          />
          <Show when={state.query}>
            <button type="button" aria-label={lang.t("common.clear")} onClick={() => set("query", "")}>
              <Icon name="close" size="small" />
            </button>
          </Show>
        </label>
      </div>
      <Show
        when={props.scoped && props.sdk && props.sessionID}
        fallback={
          <>
            <Show when={props.scoped}>
              <p>{lang.t("web.activity.selectProject")}</p>
            </Show>
            <Show when={!props.scoped && list.isLoading}>
              <TaskLoading />
            </Show>
            <Show when={list.error}>
              <TaskError error={list.error} retry={() => void list.refetch()} />
            </Show>
            <Show when={!props.scoped && list.isSuccess}>
              <TaskRows rows={rows()} search={state.query} onBack={props.onClose} />
            </Show>
          </>
        }
        keyed
      >
        {(id) => (
          <SessionTasks
            sdk={props.sdk!}
            sync={props.sync}
            id={id}
            search={state.query}
            open={open}
            onBack={props.onClose}
          />
        )}
      </Show>
    </>
  )
}

function SessionTasks(props: {
  sdk: DirectorySDK
  sync: ServerSync
  id: string
  search: string
  open: (id: string) => void
  onBack: () => void
}) {
  const lang = useLanguage()
  const command = useCommand()
  const [state, set] = createStore({ shell: "" })
  const sdk = props.sdk
  const target = { sessionID: props.id }
  const shells = useQuery(() => ({
    queryKey: [sdk.scope, sdk.directory, "web-session-shells", props.id],
    queryFn: async ({ signal }) =>
      (await sdk.client.v2.session.shells(target, { signal, throwOnError: true })).data.data,
    refetchInterval: 5000,
    retry: false,
  }))
  const agents = useQuery(() => ({
    queryKey: [sdk.scope, sdk.directory, "web-subagents", props.id],
    queryFn: async ({ signal }) =>
      (await sdk.client.v2.session.agentTasks(target, { signal, throwOnError: true })).data.data,
    refetchInterval: 5000,
    retry: false,
  }))
  const flows = createWebWorkflowQuery({ sdk, sync: props.sync, sessionID: props.id, enabled: () => true })
  const output = useQuery(() => ({
    queryKey: [sdk.scope, sdk.directory, "web-shell-output", props.id, state.shell],
    enabled: !!state.shell,
    queryFn: async ({ signal }) =>
      (await sdk.client.v2.session.shellOutput({ ...target, taskID: state.shell }, { signal, throwOnError: true })).data
        .content,
    refetchInterval:
      state.shell && shells.isSuccess && shells.data.some((s) => s.id === state.shell && s.status === "running")
        ? 3000
        : false,
    retry: false,
  }))
  const source = () => props.sync.session.data.info[props.id]?.title || sdk.directory
  const rows = createMemo<TaskRow[]>(() => [
    ...(shells.isSuccess ? shells.data : []).map(
      (s): TaskRow => ({
        id: s.id,
        kind: "terminal",
        title: s.description || s.command,
        context: s.command,
        status:
          s.status === "running" ? lang.t("web.subagents.status.running") : lang.t(`web.sessionCard.shell.${s.status}`),
        group: s.status === "running" ? "running" : "done",
        started: s.startTime,
        ended: s.endTime,
        failed: s.status === "failed",
        open: () => set("shell", s.id),
        stop:
          s.status === "running"
            ? async () => {
                await sdk.client.v2.session.stopShell({ ...target, taskID: s.id }, { throwOnError: true })
                await shells.refetch()
              }
            : undefined,
      }),
    ),
    ...(agents.isSuccess ? agents.data : []).map((a): TaskRow => {
      const status = subagentStatus(
        a,
        props.sync.session.data.session_status[a.childID],
        !!props.sync.session.data.permission[a.childID]?.length,
        !!props.sync.session.data.question[a.childID]?.length,
      )
      return {
        id: a.taskID,
        kind: "subagents",
        title: a.description || a.name,
        context: source(),
        status: lang.t(`web.subagents.status.${status}`),
        group: status.startsWith("waiting") ? "attention" : a.state === "settled" ? "done" : "running",
        started: a.timeCreated,
        ended: a.state === "settled" ? a.timeUpdated : undefined,
        failed: status === "failed",
        open: a.childID && a.state !== "preparing" ? () => props.open(a.childID) : undefined,
      }
    }),
    ...flows.runs().map(
      (f): TaskRow => ({
        id: f.id,
        kind: "workflow",
        title: f.name,
        context: [f.kind === "static" ? "Static Workflow" : "Dynamic Workflow", f.description]
          .filter(Boolean)
          .join(" · "),
        status: lang.t(`web.workflow.status.${f.status}`),
        group:
          f.status === "permission"
            ? "attention"
            : f.status === "running" || f.status === "paused"
              ? "running"
              : "done",
        started: f.startedAt,
        ended: ["completed", "failed", "stopped"].includes(f.status) ? f.updatedAt : undefined,
        failed: f.status === "failed",
        open: () => void command.options.find((o) => o.id === "web.activity.workflow-detail")?.onSlash?.(f.id),
      }),
    ),
  ])
  const error = () => shells.error || agents.error || flows.query.error
  return (
    <>
      <Show when={error()}>
        <TaskError
          error={error()}
          retry={() => {
            void shells.refetch()
            void agents.refetch()
            void flows.query.refetch()
          }}
        />
      </Show>
      <Show when={!rows().length && (shells.isLoading || agents.isLoading || flows.query.isLoading)}>
        <TaskLoading />
      </Show>
      <Show when={rows().length || !(shells.isLoading || agents.isLoading || flows.query.isLoading || error())}>
        <TaskRows rows={rows()} search={props.search} onBack={props.onBack} />
      </Show>
      <Show when={state.shell}>
        <section class="activity-shell">
          <header>
            <h2>{shells.isSuccess ? shells.data.find((s) => s.id === state.shell)?.command : ""}</h2>
            <button aria-label={lang.t("common.close")} onClick={() => set("shell", "")}>
              <InterfaceIcon name="x" size={14} />
            </button>
          </header>
          <Show when={output.error}>
            <p role="alert">{formatServerError(output.error, lang.t)}</p>
          </Show>
          <Show when={output.isLoading}>
            <WebLoading />
          </Show>
          <Show when={output.isSuccess}>
            <pre>{output.data || lang.t("web.sessionCard.noOutput")}</pre>
          </Show>
        </section>
      </Show>
    </>
  )
}

function TaskError(props: { error: unknown; retry: () => void }) {
  const lang = useLanguage()
  return (
    <div class="activity-task-error" role="alert">
      <div class="activity-task-error-copy">
        <strong>{lang.t("web.activity.loadFailed")}</strong>
        <details>
          <summary>{lang.t("web.activity.errorDetails")}</summary>
          <p>{formatServerError(props.error, lang.t)}</p>
        </details>
      </div>
      <button type="button" onClick={props.retry}>
        {lang.t("web.settings.retry")}
      </button>
    </div>
  )
}

function TaskLoading() {
  const lang = useLanguage()
  return (
    <div class="activity-task-loading" role="status" aria-label={lang.t("common.loading")}>
      <WebLoading />
      <For each={[0, 1, 2]}>
        {() => (
          <div class="activity-task-skeleton" aria-hidden="true">
            <i />
            <span />
            <small />
          </div>
        )}
      </For>
    </div>
  )
}

function TaskRows(props: { rows: TaskRow[]; search: string; onBack: () => void }) {
  const lang = useLanguage()
  const [state, set] = createStore({ pending: "", error: "", now: Date.now() })
  const millis = (value: number) => (value < 1e12 ? value * 1000 : value)
  const duration = (task: TaskRow) => {
    if (!Number.isFinite(task.started) || task.started <= 0) return ""
    const seconds = Math.max(0, ((task.ended ? millis(task.ended) : state.now) - millis(task.started)) / 1000)
    const unit = seconds >= 3600 ? "hour" : seconds >= 60 ? "minute" : "second"
    return new Intl.NumberFormat(lang.intl(), {
      style: "unit",
      unit,
      unitDisplay: "short",
      maximumFractionDigits: 0,
    }).format(seconds / (unit === "hour" ? 3600 : unit === "minute" ? 60 : 1))
  }
  createEffect(() => {
    if (!props.rows.some((row) => row.group !== "done")) return
    const timer = window.setInterval(() => {
      if (!document.hidden) set("now", Date.now())
    }, 15000)
    onCleanup(() => clearInterval(timer))
  })
  const filtered = createMemo(() =>
    props.rows
      .filter((r) =>
        (r.title + " " + r.context + " " + r.status)
          .toLocaleLowerCase()
          .includes(props.search.trim().toLocaleLowerCase()),
      )
      .toSorted((a, b) => b.started - a.started),
  )
  const stop = async (r: TaskRow) => {
    if (!r.stop || state.pending) return
    set({ pending: r.id, error: "" })
    await r
      .stop()
      .catch((e) => set("error", formatServerError(e, lang.t)))
      .finally(() => set("pending", ""))
  }
  return (
    <div class="activity-tasks-list">
      <Show when={state.error}>
        <p role="alert">{state.error}</p>
      </Show>
      <Show when={!filtered().length}>
        <div class="activity-empty">
          <WebSessionCardIcon kind="terminal" />
          <h2>{lang.t(props.search ? "web.activity.noMatch" : "web.activity.empty")}</h2>
          <p>{lang.t(props.search ? "web.activity.noMatchDescription" : "web.activity.emptyDescription")}</p>
          <Show when={!props.search}>
            <button type="button" onClick={props.onBack}>
              {lang.t("web.activity.back")}
            </button>
          </Show>
        </div>
      </Show>
      <For each={["attention", "running", "done"] as const}>
        {(group) => {
          const items = () => filtered().filter((r) => r.group === group)
          return (
            <Show when={items().length}>
              <section data-task-group={group}>
                <h2>
                  {lang.t(`web.activity.group.${group}`)} <span>{items().length}</span>
                </h2>
                <For each={items()}>
                  {(row) => (
                    <div class="activity-task-row" data-task-id={row.id}>
                      <button disabled={!row.open} onClick={row.open} class="activity-task-main" title={row.title}>
                        <i>
                          <WebSessionCardIcon kind={row.kind === "session" ? "activity" : row.kind} />
                        </i>
                        <span>
                          <strong>{row.title}</strong>
                          <small title={row.context}>{row.context}</small>
                        </span>
                      </button>
                      <div class="activity-task-meta">
                        <span data-group={row.group} data-failed={row.failed ? "true" : undefined}>
                          {row.status}
                        </span>
                        <time
                          title={
                            row.started > 0 ? new Date(millis(row.started)).toLocaleString(lang.intl()) : undefined
                          }
                        >
                          {row.ended || row.group !== "done"
                            ? duration(row)
                            : new Date(millis(row.started)).toLocaleDateString(lang.intl())}
                        </time>
                      </div>
                      <Show when={row.stop}>
                        <button
                          class="activity-stop"
                          aria-label={lang.t(state.pending === row.id ? "web.activity.stopping" : "web.agents.stop")}
                          disabled={!!state.pending}
                          onClick={() => void stop(row)}
                        >
                          <Show when={state.pending === row.id} fallback={lang.t("web.agents.stop")}>
                            <span class="web-loading-ring" aria-hidden="true" />
                          </Show>
                        </button>
                      </Show>
                    </div>
                  )}
                </For>
              </section>
            </Show>
          )
        }}
      </For>
    </div>
  )
}
