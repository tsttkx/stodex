import { createEffect, createMemo, onCleanup, Show, untrack } from "solid-js"
import { createStore } from "solid-js/store"
import { WebSubagentHeading, WebSubagentLoading } from "./web-subagent-heading"
import { DataProvider } from "@stodex-ai/session-ui/context"
import type { Session } from "@stodex-ai/sdk/v2"
import type { DirectorySDK } from "@/context/sdk"
import type { ServerSync } from "@/context/server-sync"
import { useLanguage } from "@/context/language"
import { formatServerError } from "@/utils/server-errors"
import { revertedMessageIDs } from "@/utils/session-revert"
import { subagentStatus, type WebSubagent } from "@/utils/web-subagents"
import { WorkflowTranscript } from "./dialog-web-workflows"
import { WebSubagentMessage } from "./web-subagent-message"

export function WebSubagentConversation(props: {
  sdk: DirectorySDK
  sync: ServerSync
  task: () => WebSubagent
  tasks: () => WebSubagent[]
  current: () => boolean
  onBack: () => void
}) {
  const language = useLanguage()
  const [state, setState] = createStore({
    loading: true,
    error: "",
    retry: 0,
    path: [] as string[],
    tools: {} as Record<string, boolean>,
    process: {} as Record<string, boolean>,
  })
  const sessionID = createMemo(() => state.path.at(-1) ?? props.task().childID)
  const selected = () =>
    props.tasks().find((item) => item.childID === sessionID()) ??
    (sessionID() === props.task().childID ? props.task() : undefined)
  const info = () => props.sync.session.data.info[sessionID()]
  const preparing = createMemo(() => selected()?.state === "preparing")
  const current = () => props.current()
  createEffect(() => {
    if (!current()) return
    const id = sessionID()
    state.retry
    if (preparing()) {
      setState({ loading: false, error: "" })
      return
    }
    const selection = { alive: true }
    props.sync.session.pin(id)
    const force = untrack(
      () =>
        !!state.error || (props.sync.session.data.message[id] !== undefined && !props.sync.session.fresh(id, 15_000)),
    )
    setState({ loading: true, error: "" })
    void props.sync.session
      .sync(id, { force })
      .catch((error: unknown) => {
        if (selection.alive && current()) setState("error", formatServerError(error, language.t))
      })
      .finally(() => {
        if (selection.alive && current()) setState("loading", false)
      })
    onCleanup(() => {
      selection.alive = false
      props.sync.session.unpin(id)
    })
  })
  const messages = createMemo(() => {
    const id = sessionID()
    const items = props.sync.session.data.message[id] ?? []
    const hidden = revertedMessageIDs(items, props.sync.session.data.info[id]?.revert)
    return items
      .filter((item) => !hidden.has(item.id))
      .toSorted((left, right) => left.time.created - right.time.created)
  })
  const status = () => {
    const task = selected()
    if (!task) return
    const value = subagentStatus(
      task,
      props.sync.session.data.session_status[sessionID()],
      !!props.sync.session.data.permission[sessionID()]?.length,
      !!props.sync.session.data.question[sessionID()]?.length,
    )
    return value === "completed" || value === "running" ? undefined : language.t(`web.subagents.status.${value}`)
  }
  const loading = () => state.loading && !state.error && !messages().length
  return (
    <>
      <div
        class="web-subagent-detail"
        data-component="web-subagent-detail"
        data-subagent-session-id={sessionID()}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.defaultPrevented || !state.path.length) return
          event.preventDefault()
          event.stopPropagation()
          setState("path", (path) => path.slice(0, -1))
        }}
      >
        <WebSubagentHeading
          seed={selected()?.name || info()?.title || sessionID()}
          name={selected()?.name || info()?.title || language.t("web.subagents.title")}
          description={selected()?.description}
          model={info()?.model?.id || selected()?.model || selected()?.agent || info()?.agent}
          variant={info()?.model?.variant}
          status={status()}
          onBack={() => {
            if (state.path.length) return setState("path", (path) => path.slice(0, -1))
            props.onBack()
          }}
        />
        <Show when={!loading()} fallback={<WebSubagentLoading />}>
          <Show when={selected()?.outcome?.status !== "completed" && selected()?.outcome?.reason}>
            {(reason) => (
              <div data-subagent-result>
                <strong>{language.t("web.subagents.result")}</strong>
                <p>{reason()}</p>
              </div>
            )}
          </Show>
          <Show when={state.error}>
            <p role="alert">{state.error}</p>
            <button
              type="button"
              data-action="subagent-detail-retry"
              onClick={() => setState("retry", (value) => value + 1)}
            >
              {language.t("web.settings.retry")}
            </button>
          </Show>
          <Show when={!state.loading && !state.error && !messages().length}>
            <p>{language.t("web.workflow.noTranscript")}</p>
          </Show>
          <DataProvider
            directory={props.sdk.directory}
            onNavigateToSession={(target) => {
              if (!current() || target === sessionID()) return
              setState("path", (path) => [...path, target])
            }}
            onSessionHref={() => ""}
            data={{
              ...props.sync.session.data,
              session: Object.values(props.sync.session.data.info).filter((item): item is Session => !!item),
            }}
          >
            <Show when={sessionID()} keyed>
              {(id) => (
                <WorkflowTranscript
                  sync={props.sync}
                  sessionID={id}
                  scrollHistory
                  messages={messages()}
                  renderMessage={(message, imageGroups, processGroups) => {
                    const key = `${id}:${message.role === "assistant" ? message.parentID : message.id}`
                    return (
                      <WebSubagentMessage
                        imageGroups={imageGroups()}
                        processGroups={processGroups()}
                        toolState={state.tools}
                        onToolChange={(key, value) => setState("tools", key, value)}
                        message={message}
                        messages={messages()}
                        sync={props.sync}
                        sessionID={id}
                        processOpen={!!state.process[key]}
                        onProcessChange={(open) => setState("process", key, open)}
                      />
                    )
                  }}
                  onLoad={() => setState("error", "")}
                  onError={(target, error) => {
                    if (current() && sessionID() === target) setState("error", formatServerError(error, language.t))
                  }}
                />
              )}
            </Show>
          </DataProvider>
        </Show>
      </div>
    </>
  )
}
