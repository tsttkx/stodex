import { createMemo, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useQuery } from "@tanstack/solid-query"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import type { DirectorySDK } from "@/context/sdk"
import type { ServerSync } from "@/context/server-sync"
import { useLanguage } from "@/context/language"
import { formatServerError } from "@/utils/server-errors"
import { subagentDuration, subagentStatus, type WebSubagent } from "@/utils/web-subagents"
import "./web-subagents.css"

export function WebSubagents(props: { sdk: DirectorySDK; sync: ServerSync; sessionID: string }) {
  const owner = () => JSON.stringify([props.sdk.scope, props.sdk.directory, props.sessionID])
  return (
    <Show when={owner()} keyed>
      {(key) => {
        const target = { sdk: props.sdk, sync: props.sync, sessionID: props.sessionID }
        return <SessionSubagents {...target} current={() => owner() === key} />
      }}
    </Show>
  )
}

function SessionSubagents(props: { sdk: DirectorySDK; sync: ServerSync; sessionID: string; current: () => boolean }) {
  const language = useLanguage()
  const dialog = useDialog()
  const [state, setState] = createStore({ alive: true, expanded: false, tab: "active", opening: "", error: "" })
  onCleanup(() => {
    setState("alive", false)
  })
  const tasks = useQuery(() => ({
    queryKey: [props.sdk.scope, props.sdk.directory, "web-subagents", props.sessionID],
    queryFn: async ({ signal }) => {
      const response = await props.sdk.client.v2.session.agentTasks(
        { sessionID: props.sessionID },
        { signal, throwOnError: true },
      )
      return response.data.data
    },
    refetchInterval: (query) =>
      query.state.data?.some((item) => item.state !== "settled") ||
      props.sync.session.data.session_status[props.sessionID]?.type === "busy" ||
      props.sync.session.data.session_status[props.sessionID]?.type === "retry"
        ? 3000
        : 30000,
    retry: false,
  }))
  onCleanup(
    props.sdk.event.listen(({ details: event }) => {
      if (
        event.type !== "session.next.agent-task.reserved" &&
        event.type !== "session.next.agent-task.claimed" &&
        event.type !== "session.next.agent-task.settled" &&
        event.type !== "session.next.agent-task.delivery-failed"
      )
        return
      if (
        event.properties.sessionID !== props.sessionID &&
        !tasks.data?.some((task) => task.childID === event.properties.sessionID)
      )
        return
      void tasks.refetch({ cancelRefetch: false })
    }),
  )
  const active = createMemo(() => (tasks.data ?? []).filter((item) => item.state !== "settled"))
  const done = createMemo(() => (tasks.data ?? []).filter((item) => item.state === "settled"))
  const selected = createMemo(() => (state.tab === "active" ? active() : done()))
  const byID = createMemo(() => new Map((tasks.data ?? []).map((task) => [task.childID, task])))
  const error = () => state.error || (tasks.error ? formatServerError(tasks.error, language.t) : "")
  const status = (task: WebSubagent) =>
    subagentStatus(
      task,
      props.sync.session.data.session_status[task.childID],
      !!props.sync.session.data.permission[task.childID]?.length,
      !!props.sync.session.data.question[task.childID]?.length,
    )
  const label = (task: WebSubagent) => language.t(`web.subagents.status.${status(task)}`)
  const open = async (task: WebSubagent, trigger: HTMLButtonElement) => {
    if (state.opening || !props.current()) return
    const panel = trigger.closest('[data-component="web-subagents"]')
    setState({ opening: task.childID, error: "" })
    const module = await import("./dialog-web-subagent").catch((cause: unknown) => {
      if (state.alive && props.current()) setState("error", formatServerError(cause, language.t))
    })
    if (!state.alive || !props.current()) return
    setState("opening", "")
    if (!module) return
    const { DialogWebSubagent } = module
    await dialog.show(() => (
      <DialogWebSubagent
        sdk={props.sdk}
        sync={props.sync}
        task={() => tasks.data?.find((item) => item.childID === task.childID) ?? task}
        tasks={() => tasks.data ?? []}
        current={() => state.alive && props.current()}
        trigger={() => {
          // Update Kobalte's stored ref when a task moves tabs, before its portal
          // unmounts on close and can dispose the detail's isOpen effect.
          tasks.data
          if (!state.alive || !props.current() || !panel?.isConnected) return
          if (trigger.isConnected) return trigger
          // Polling may replace a row or move a settled task into the Done tab.
          return (
            [...panel.querySelectorAll<HTMLButtonElement>(".web-subagents-row")].find(
              (row) => row.dataset.subagentSessionId === task.childID,
            ) ??
            panel.querySelector<HTMLButtonElement>('[data-action="subagents-toggle"]') ??
            undefined
          )
        }}
      />
    ))
  }
  return (
    <Show when={tasks.data?.length || error()}>
      <section class="web-subagents" data-component="web-subagents" aria-label={language.t("web.subagents.title")}>
        <button
          type="button"
          class="web-subagents-toggle"
          data-action="subagents-toggle"
          aria-expanded={state.expanded}
          onClick={() => setState("expanded", (value) => !value)}
        >
          <span aria-hidden="true">{state.expanded ? "⌄" : "›"}</span>
          <strong>{language.t("web.subagents.title")}</strong>
          <span>{language.t("web.subagents.count", { active: active().length, done: done().length })}</span>
        </button>
        <Show when={error()}>
          <div class="web-subagents-error" role="alert">
            <span>{error()}</span>
            <button
              type="button"
              data-action="subagents-retry"
              disabled={tasks.isFetching}
              onClick={() => {
                setState("error", "")
                void tasks.refetch()
              }}
            >
              {language.t("web.settings.retry")}
            </button>
          </div>
        </Show>
        <Show when={state.expanded}>
          <div class="web-subagents-tabs" role="tablist" aria-label={language.t("web.subagents.title")}>
            <For each={["active", "done"] as const}>
              {(tab) => (
                <button type="button" role="tab" aria-selected={state.tab === tab} onClick={() => setState("tab", tab)}>
                  {language.t(`web.subagents.${tab}`)} ({tab === "active" ? active().length : done().length})
                </button>
              )}
            </For>
          </div>
          <div class="web-subagents-list" role="tabpanel">
            {/* Poll snapshots update objects; keep each child's focused button mounted. */}
            <For each={selected().map((task) => task.childID)}>
              {(id) => (
                <Show when={byID().get(id)}>
                  {(task) => (
                    <button
                      type="button"
                      class="web-subagents-row"
                      data-subagent-session-id={task().childID}
                      data-subagent-state={task().state}
                      data-subagent-status={status(task())}
                      disabled={!!state.opening}
                      onClick={(event) => void open(task(), event.currentTarget)}
                    >
                      <span class="web-subagents-row-heading">
                        <strong title={task().name}>{task().name}</strong>
                        <span>{label(task())}</span>
                      </span>
                      <span class="web-subagents-description">{task().description}</span>
                      <span class="web-subagents-meta">
                        {task().agent} ·{" "}
                        {language.t("web.subagents.duration", {
                          seconds: Math.round(subagentDuration(task(), tasks.dataUpdatedAt) / 1000),
                        })}{" "}
                        ·{" "}
                        {language.t("web.subagents.updated", {
                          time: new Date(task().timeUpdated).toLocaleTimeString(),
                        })}
                      </span>
                      <Show when={task().outcome?.reason}>
                        <span class="web-subagents-result">{task().outcome?.reason}</span>
                      </Show>
                    </button>
                  )}
                </Show>
              )}
            </For>
            <Show when={!selected().length}>
              <p class="web-subagents-empty">
                {language.t(state.tab === "active" ? "web.subagents.emptyActive" : "web.subagents.emptyDone")}
              </p>
            </Show>
          </div>
        </Show>
      </section>
    </Show>
  )
}
