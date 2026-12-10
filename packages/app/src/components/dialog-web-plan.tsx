import { WebLoading } from "@/components/web-loading"
import { onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { WebCommandDialog } from "./web-command-dialog"
import { Markdown } from "@stodex-ai/session-ui/markdown"
import type { DirectorySDK } from "@/context/sdk"
import WebFileEditor, { type WebEditorFile } from "./web-file-editor"
import { formatServerError } from "@/utils/server-errors"
import { useLanguage } from "@/context/language"

type PlanDraft = { path: string; exists: boolean; content: string; draft?: string; saving: boolean; error: string }
// Preserve unsaved plans when a dialog closes or its host session changes, scoped to the actual server.
const drafts = new Map<string, ReturnType<typeof createDraft>>()
const createDraft = () => createStore<PlanDraft>({ path: "", exists: false, content: "", saving: false, error: "" })

export function DialogWebPlan(props: {
  sdk: DirectorySDK
  sessionID: string
  editing: boolean
  active: () => boolean
}) {
  const sdk = props.sdk
  const language = useLanguage()
  const l = (zh: string, en: string) => (language.locale().startsWith("zh") ? zh : en)
  const key = JSON.stringify([sdk.scope, sdk.directory, props.sessionID])
  const entry = drafts.get(key) ?? createDraft()
  drafts.set(key, entry)
  const [state, setState] = entry
  const [view, setView] = createStore({ loading: !state.path })
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  const failure = (error: unknown) =>
    error && typeof error === "object" && "message" in error && typeof error.message === "string"
      ? error.message
      : formatServerError(error, language.t, language.t("common.requestFailed"))
  const load = async (discard = false) => {
    if (state.saving || !props.active()) return
    setView("loading", true)
    const pendingDraft = state.draft
    await sdk.client.webSession
      .plan({ sessionID: props.sessionID }, { signal: controller.signal, throwOnError: true })
      .then(
        (result) => {
          if (controller.signal.aborted) return
          // A pending read never replaces an edited buffer.
          if ((state.draft !== undefined && !discard) || (discard && state.draft !== pendingDraft)) return
          setState({ ...result.data, draft: undefined, error: "" })
        },
        (error: unknown) => {
          if (!controller.signal.aborted) setState("error", failure(error))
        },
      )
    if (!controller.signal.aborted) setView("loading", false)
  }
  const file: WebEditorFile = {
    get: () => ({
      content: { type: "text", content: state.content },
      draft: state.draft,
      saving: state.saving,
      saveError: state.error,
    }),
    edit: (_, content) => {
      if (props.active()) setState("draft", content === state.content ? undefined : content)
    },
    save: async () => {
      if (!props.active() || state.saving || state.draft === undefined) return
      const content = state.draft
      const expectedContent = state.content
      setState({ saving: true, error: "" })
      // A dispatched write belongs to this captured session even if the dialog closes.
      await sdk.client.webSession
        .savePlan({ sessionID: props.sessionID, content, expectedContent }, { throwOnError: true })
        .then(
          (result) => {
            const current = state.draft ?? state.content
            setState({ ...result.data, draft: current === content ? undefined : current, saving: false })
          },
          (error: unknown) => setState({ saving: false, error: failure(error) }),
        )
    },
    discard: () => load(true),
    setSelectedLines: () => undefined,
  }
  onMount(() => {
    void load()
  })
  return (
    <WebCommandDialog title={l("当前计划", "Current Plan")} size={props.editing ? "x-large" : "large"}>
      <div data-component="web-plan" class="space-y-3">
        <Show when={!props.active()}>
          <p role="status">
            {l(
              "会话已切换，请在当前会话重新打开 /plan。未保存的修改已保留。",
              "This session has changed. Reopen /plan in the current session. Unsaved edits are retained.",
            )}
          </p>
        </Show>
        <Show when={view.loading}>
          <p>
            <WebLoading fill />
          </p>
        </Show>
        <Show when={state.error && (!props.editing || !state.exists)}>
          <p role="alert">{state.error}</p>
        </Show>
        <Show when={!view.loading && !state.exists && !state.error}>
          <p>{l("已处于规划模式，尚未生成计划。", "Already in plan mode. No plan written yet.")}</p>
        </Show>
        <Show when={state.exists}>
          <Show
            when={props.editing}
            fallback={
              <>
                <p class="break-all text-text-weak">{state.path}</p>
                <div class="max-h-[65vh] overflow-auto">
                  <Markdown text={state.content} />
                </div>
                <p>{l("输入 /plan open 编辑此计划", "/plan open to edit this plan")}</p>
              </>
            }
          >
            <div class="h-[65vh]">
              <WebFileEditor path={state.path} active={props.active()} file={file} readOnly={!props.active()} />
            </div>
          </Show>
        </Show>
      </div>
    </WebCommandDialog>
  )
}
