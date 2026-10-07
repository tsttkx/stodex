import { createEffect, createMemo, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useDialogContext } from "@kobalte/core/dialog"
import { Dialog } from "@stodex-ai/ui/dialog"
import { DataProvider } from "@stodex-ai/session-ui/context"
import type { Session } from "@stodex-ai/sdk/v2"
import type { DirectorySDK } from "@/context/sdk"
import type { ServerSync } from "@/context/server-sync"
import { useLanguage } from "@/context/language"
import { formatServerError } from "@/utils/server-errors"
import { revertedMessageIDs } from "@/utils/session-revert"
import { subagentStatus, type WebSubagent } from "@/utils/web-subagents"
import { WorkflowTranscript } from "./dialog-web-workflows"

export function DialogWebSubagent(props: {
  sdk: DirectorySDK
  sync: ServerSync
  task: () => WebSubagent
  tasks: () => WebSubagent[]
  current: () => boolean
  trigger: () => HTMLButtonElement | undefined
}) {
  const language = useLanguage()
  const modal = useDialogContext()
  const [state, setState] = createStore({ loading: true, error: "", retry: 0, path: [] as string[] })
  const sessionID = createMemo(() => state.path.at(-1) ?? props.task().childID)
  const selected = () =>
    props.tasks().find((item) => item.childID === sessionID()) ??
    (sessionID() === props.task().childID ? props.task() : undefined)
  const info = () => props.sync.session.data.info[sessionID()]
  const preparing = createMemo(() => selected()?.state === "preparing")
  const current = () => props.current() && modal.isOpen()
  createEffect(() => {
    // Lazy loading disables the row before DialogProvider captures focus. Restore
    // the actual trigger through Kobalte's close lifecycle, including Esc/overlay.
    modal.isOpen()
    modal.setTriggerRef(props.current() ? props.trigger() : undefined)
  })
  createEffect(() => {
    if (!props.current() && modal.isOpen()) modal.close()
  })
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
    setState({ loading: true, error: "" })
    void props.sync.session
      .sync(id, { force: true })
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
    <Dialog title={selected()?.name || info()?.title || language.t("web.subagents.title")} size="x-large">
      <div class="web-subagent-detail" data-component="web-subagent-detail" data-subagent-session-id={sessionID()}>
        <header>
          <Show when={selected()?.description}>{(description) => <p>{description()}</p>}</Show>
          <span>
            {selected()?.agent || info()?.agent}
            <Show when={status()}>{(value) => <> · {language.t(`web.subagents.status.${value()}`)}</>}</Show>
          </span>
        </header>
        <Show when={selected()?.outcome?.reason}>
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
        <Show when={state.loading}>
          <p role="status">{language.t("common.loading")}</p>
        </Show>
        <Show when={preparing() && !messages().length}>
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
                onLoad={() => setState("error", "")}
                onError={(target, error) => {
                  if (current() && sessionID() === target) setState("error", formatServerError(error, language.t))
                }}
              />
            )}
          </Show>
        </DataProvider>
        <button
          type="button"
          data-action="subagent-back"
          onClick={() => {
            if (state.path.length) return setState("path", (path) => path.slice(0, -1))
            modal.close()
          }}
        >
          {language.t("common.goBack")}
        </button>
      </div>
    </Dialog>
  )
}
