import { WebLoading } from "@/components/web-loading"
import { createEffect, createMemo, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { WebCommandDialog } from "./web-command-dialog"
import { DialogSelectionList } from "./dialog-selection-list"
import { ButtonV2 } from "@stodex-ai/ui/v2/button-v2"
import { useDialogContext } from "@kobalte/core/dialog"
import type { DirectorySDK } from "@/context/sdk"
import { useLanguage } from "@/context/language"
import { formatServerError } from "@/utils/server-errors"
import { webHookContent, webHookEvents, type WebHook } from "@/utils/web-hooks"

const eventNames = {
  PreToolUse: "调用工具前",
  PostToolUse: "调用工具后",
  PostToolUseFailure: "工具调用失败",
  PermissionDenied: "权限被拒绝",
  Notification: "收到通知",
  UserPromptSubmit: "提交消息",
  SessionStart: "会话开始",
  SessionEnd: "会话结束",
  Stop: "回复结束",
  StopFailure: "回复异常结束",
  SubagentStart: "子智能体启动",
  SubagentStop: "子智能体停止",
  PreCompact: "压缩上下文前",
  PostCompact: "压缩上下文后",
  PermissionRequest: "请求权限",
  Setup: "初始化",
  TeammateIdle: "队员空闲",
  TaskCreated: "创建任务",
  TaskCompleted: "任务完成",
  Elicitation: "请求补充信息",
  ElicitationResult: "收到补充信息",
  ConfigChange: "配置变更",
  WorktreeCreate: "创建工作树",
  WorktreeRemove: "移除工作树",
  InstructionsLoaded: "加载指令",
  CwdChanged: "工作目录变更",
  FileChanged: "文件变更",
} satisfies Record<WebHook["event"], string>

export function DialogWebHooks(props: { sdk: DirectorySDK; current?: () => boolean }) {
  const sdk = props.sdk
  const language = useLanguage()
  const modal = useDialogContext()
  const controller = new AbortController()
  const [state, setState] = createStore({
    loading: true,
    error: "",
    hooks: [] as WebHook[],
    disabled: false,
    event: undefined as WebHook["event"] | undefined,
    matcher: undefined as string | undefined,
    selected: undefined as WebHook | undefined,
  })
  let content: HTMLDivElement | undefined
  onCleanup(() => controller.abort())
  createEffect(() => {
    if (props.current?.() === false || !modal.isOpen()) controller.abort()
    if (props.current?.() === false && modal.isOpen()) modal.close()
  })
  const current = () => !controller.signal.aborted && props.current?.() !== false
  const read = async () => {
    if (!current()) return
    setState({ loading: true, error: "" })
    const options = { signal: controller.signal, throwOnError: true as const }
    await sdk.client.webHooks.list({}, options).then(
      (result) => {
        if (current()) setState({ hooks: [...result.data.hooks], disabled: result.data.disabled })
      },
      (error: unknown) => {
        if (current()) setState("error", formatServerError(error))
      },
    )
    if (current()) setState("loading", false)
  }
  onMount(() => void read())
  createEffect(() => {
    state.event
    state.matcher
    state.selected
    state.loading
    queueMicrotask(() => {
      if (current())
        (
          content?.querySelector<HTMLElement>('[role="option"]') ??
          content?.querySelector<HTMLElement>("button") ??
          content
        )?.focus()
    })
  })
  const back = () => {
    if (state.selected) return setState("selected", undefined)
    if (state.matcher !== undefined) return setState("matcher", undefined)
    if (state.event) return setState("event", undefined)
    modal.close()
  }
  const matches = createMemo(() => state.hooks.filter((hook) => hook.event === state.event))
  const matchers = createMemo(() =>
    [...new Set(matches().map((hook) => hook.matcher))].sort((left, right) => {
      const sources = [...new Set(state.hooks.map((hook) => hook.path ?? hook.source))]
      const priority = (matcher: string) =>
        Math.min(
          ...matches()
            .filter((hook) => hook.matcher === matcher)
            .map((hook) => sources.indexOf(hook.path ?? hook.source)),
        )
      return priority(left) - priority(right) || left.localeCompare(right)
    }),
  )
  const hooks = createMemo(() =>
    matches().filter((hook) => state.matcher === undefined || hook.matcher === state.matcher),
  )
  const listing = () => state.event && (!webHookEvents[state.event] || state.matcher !== undefined)
  const source = (hook: WebHook) => hook.path ?? language.t("web.hooks.inline")
  return (
    <WebCommandDialog title={language.t("web.hooks.title")}>
      <div
        ref={content}
        tabindex={-1}
        data-component="web-hooks"
        data-kb-top-layer
        class="space-y-3"
        onKeyDown={(event) => {
          if (event.isComposing) return
          if (event.key === "Escape" || event.key === "ArrowLeft") {
            event.preventDefault()
            event.stopPropagation()
            back()
            return
          }
          if (event.key === " " && event.target instanceof HTMLElement) {
            const option = event.target.closest<HTMLElement>('[role="option"]')
            if (!option) return
            event.preventDefault()
            option.click()
          }
        }}
      >
        <Show when={state.event}>
          <ButtonV2 variant="ghost" onClick={back} data-action="hooks-back">
            {language.t("common.goBack")}
          </ButtonV2>
        </Show>
        <Show when={state.loading}>
          <p>
            <WebLoading fill />
          </p>
        </Show>
        <Show when={state.error}>
          <p role="alert">{state.error}</p>
          <ButtonV2 variant="outline" onClick={() => void read()}>
            {language.t("web.settings.retry")}
          </ButtonV2>
        </Show>
        <Show when={!state.loading && !state.error}>
          <p class="web-command-description">{language.t("web.hooks.readonly")}</p>
          <Show when={state.disabled}>
            <p role="status">{language.t("web.hooks.disabled")}</p>
          </Show>
          <Show when={!state.disabled}>
            <Show when={!state.event}>
              <Show when={!state.hooks.length}>
                <p>{language.t("web.hooks.empty")}</p>
              </Show>
              <DialogSelectionList
                items={Object.keys(webHookEvents) as WebHook["event"][]}
                key={(event) => event}
                onSelect={(event) => setState("event", event)}
              >
                {(event) => (
                  <span data-hook-choice>
                    <Show when={language.locale().startsWith("zh")} fallback={<span>{event}</span>}>
                      <span>{eventNames[event]}</span>
                      <span data-hook-id>{event}</span>
                    </Show>
                    <span data-hook-count>({state.hooks.filter((hook) => hook.event === event).length})</span>
                  </span>
                )}
              </DialogSelectionList>
            </Show>
            <Show when={state.event && !state.selected}>
              <h3 class="font-medium">{state.event}</h3>
              <Show when={!matches().length}>
                <p>{language.t("web.hooks.empty")}</p>
              </Show>
              <Show when={!listing()}>
                <DialogSelectionList
                  items={matchers}
                  key={(matcher) => matcher}
                  onSelect={(matcher) => setState("matcher", matcher)}
                >
                  {(matcher) => (
                    <span data-hook-choice>
                      {matcher || language.t("web.hooks.all")}
                    </span>
                  )}
                </DialogSelectionList>
              </Show>
              <Show when={listing()}>
                <DialogSelectionList
                  items={hooks}
                  key={(hook) => `${hook.path ?? hook.source}:${hook.matcher}:${JSON.stringify(hook.config)}`}
                  onSelect={(hook) => setState("selected", hook)}
                >
                  {(hook) => (
                    <span data-hook-choice class="min-w-0 truncate" title={`${webHookContent(hook)} (${source(hook)})`}>
                      <span class="font-medium">{hook.config.type}</span>: {webHookContent(hook)}{" "}
                      <span class="text-text-weak">({source(hook)})</span>
                    </span>
                  )}
                </DialogSelectionList>
              </Show>
            </Show>
            <Show when={state.selected}>
              {(hook) => (
                <section class="space-y-2" data-component="web-hook-detail">
                  <p>
                    {language.t("web.hooks.event")}: {hook().event}
                  </p>
                  <Show when={webHookEvents[hook().event]}>
                    <p>
                      {language.t("web.hooks.matcher")}: {hook().matcher || language.t("web.hooks.all")}
                    </p>
                  </Show>
                  <p>
                    {language.t("web.hooks.type")}: {hook().config.type}
                  </p>
                  <p class="break-all">
                    {language.t("web.hooks.source")}: {source(hook())}
                  </p>
                  <pre class="whitespace-pre-wrap break-all rounded-md bg-background-stronger p-3" data-scrollable>
                    {JSON.stringify(hook().config, null, 2)}
                  </pre>
                </section>
              )}
            </Show>
          </Show>
        </Show>
      </div>
    </WebCommandDialog>
  )
}
