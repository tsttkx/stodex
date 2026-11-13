import { createEffect, createMemo, onCleanup, onMount, Show, untrack } from "solid-js"
import { createStore } from "solid-js/store"
import { IconButton } from "@stodex-ai/ui/icon-button"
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
    process: {} as Record<string, boolean>,
  })
  const sessionID = createMemo(() => state.path.at(-1) ?? props.task().childID)
  const selected = () =>
    props.tasks().find((item) => item.childID === sessionID()) ??
    (sessionID() === props.task().childID ? props.task() : undefined)
  const info = () => props.sync.session.data.info[sessionID()]
  const preparing = createMemo(() => selected()?.state === "preparing")
  const current = () => props.current()
  let backButton: HTMLButtonElement | undefined
  onMount(() => backButton?.focus({ preventScroll: true }))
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
    return subagentStatus(
      task,
      props.sync.session.data.session_status[sessionID()],
      !!props.sync.session.data.permission[sessionID()]?.length,
      !!props.sync.session.data.question[sessionID()]?.length,
    )
  }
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
        <header class="web-subagent-heading">
          <IconButton
            ref={backButton}
            icon="arrow-left"
            variant="ghost"
            data-action="subagent-back"
            aria-label={language.t("common.goBack")}
            onClick={() => {
              if (state.path.length) return setState("path", (path) => path.slice(0, -1))
              props.onBack()
            }}
          />
          <strong title={selected()?.description}>
            <span class="web-subagent-heading-avatar" aria-hidden="true">
              ✿
            </span>
            {selected()?.name || info()?.title || language.t("web.subagents.title")}
          </strong>
          <span>{info()?.model?.id || selected()?.model || selected()?.agent || info()?.agent}</span>
        </header>
        <Show when={status() !== "running" && status()}>
          {(value) => <div class="web-subagent-status">{language.t(`web.subagents.status.${value()}`)}</div>}
        </Show>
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
        <Show when={state.loading && !messages().length}>
          <p role="status">{language.t("common.loading")}</p>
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
                messages={messages()}
                renderMessage={(message, imageGroups) => {
                  const key = `${id}:${message.role === "assistant" ? message.parentID : message.id}`
                  return (
                    <WebSubagentMessage
                      imageGroups={imageGroups()}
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
      </div>
    </>
  )
}
