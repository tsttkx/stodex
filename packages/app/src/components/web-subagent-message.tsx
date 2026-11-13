import { createEffect, createMemo, For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import type { AssistantMessage, Message, ReasoningPart, TextPart, ToolPart } from "@stodex-ai/sdk/v2"
import { MessageDivider, Part, partDefaultOpen, TextPartActions } from "@stodex-ai/session-ui/message-part"
import { SessionRetry } from "@stodex-ai/session-ui/session-retry"
import { TextShimmer } from "@stodex-ai/ui/text-shimmer"
import { useData } from "@stodex-ai/session-ui/context"
import { partTextKey, readPartText } from "@stodex-ai/session-ui/message-part-text"
import { Icon } from "@stodex-ai/ui/icon"
import { DiffChanges } from "@stodex-ai/ui/diff-changes"
import type { ServerSync } from "@/context/server-sync"
import { useLanguage } from "@/context/language"
import { useSettings } from "@/context/settings"
import { visibleRevertParts } from "@/utils/session-revert"
import { webTaskNotification } from "@/utils/web-task-notification"
import { webAgentActivity } from "@/utils/web-activity"
import { WebAgentActivityLine } from "./web-agent-activity-line"
import { WebTaskNotification } from "./web-task-notification"
import { WebSessionCardIcon } from "./web-session-card-icon"
import { WebMemoryNotice } from "./web-memory-notice"
import { WebCompactionFailureNotice, WebCompactionNotice, WebCompactionProgressView } from "./web-compaction"
import { webCompaction, webCompactionFailure } from "@/utils/web-compaction"
import {
  isWebCompactionContext,
  isWebMemoryNotification,
  webMemoryUpdate,
} from "@/pages/session/timeline/web-process-rows"
import { Timeline } from "@/pages/session/timeline/rows"
import { WebTurnError, WebTurnThinking } from "./web-turn-state"
import {
  WebContextGroup,
  WebToolStep,
  WebThinkingStep,
  WebEditDiff,
  WebImageActivity,
  webToolFiles,
} from "@/pages/session/timeline/web-process-group"
import type { childImageGroups } from "@/pages/session/timeline/web-tool-files"

export function WebSubagentMessage(props: {
  message: Message
  messages: Message[]
  imageGroups: ReturnType<typeof childImageGroups>
  sync: ServerSync
  sessionID: string
  processOpen: boolean
  onProcessChange: (open: boolean) => void
  toolState?: Record<string, boolean>
  onToolChange?: (id: string, open: boolean) => void
}) {
  const language = useLanguage()
  const settings = useSettings()
  const data = useData()
  const activity = (part: ToolPart) => {
    if (
      !data.navigateToSession ||
      !["task", "agent"].includes(part.tool.toLowerCase()) ||
      part.state.status !== "completed"
    )
      return
    const current = webAgentActivity(part)
    const target = current?.childID ?? part.state.metadata.sessionId ?? part.state.metadata.agentId
    const name = current?.name ?? part.state.input.name ?? part.state.input.description
    if (typeof target !== "string" || !target.startsWith("ses_") || typeof name !== "string" || !name.trim()) return
    const label = current
      ? language
          .t(current.status === "started" ? "web.activity.agentsStarted" : "web.activity.agentsCompleted", {
            names: "\uFFFC",
          })
          .split("\uFFFC")
      : ["", ""]
    return { id: target, name, label }
  }
  const [state, setState] = createStore({ tools: {} as Record<string, boolean>, files: false, change: "" })
  const toolOpen = (id: string, fallback = false) => (props.toolState ?? state.tools)[id] ?? fallback
  const setToolOpen = (id: string, open: boolean) =>
    props.onToolChange ? props.onToolChange(id, open) : setState("tools", id, open)
  const text = (part: TextPart | ReasoningPart) => readPartText(props.sync.session.data.part_text_accum_delta, part)
  const visibleParts = (message: Message) =>
    visibleRevertParts(
      props.sync.session.parts(message.id),
      message.id,
      props.sync.session.data.info[props.sessionID]?.revert,
    )
  const parts = createMemo(() =>
    visibleParts(props.message).filter(
      (part) =>
        !isWebCompactionContext(part) &&
        (part.type !== "text" || !part.ignored) &&
        ((part.type !== "text" && part.type !== "reasoning") || !!text(part)),
    ),
  )
  const progress = createMemo(() => {
    if (props.message.role !== "user") return
    const notice = webTaskNotification(props.message, visibleParts(props.message))
    return notice
  })
  const siblings = createMemo(() => {
    const message = props.message
    return message.role === "assistant"
      ? props.messages.filter(
          (item): item is AssistantMessage => item.role === "assistant" && item.parentID === message.parentID,
        )
      : []
  })
  const turnParts = createMemo(() =>
    siblings().flatMap((message) => visibleParts(message).map((part) => ({ part, message }))),
  )
  const tools = createMemo(() =>
    turnParts().flatMap((entry) => (entry.part.type === "tool" ? [{ part: entry.part, message: entry.message }] : [])),
  )
  const memory = createMemo(() => webMemoryUpdate(turnParts().map((entry) => entry.part)))
  const lastSibling = () => props.message.id === siblings().at(-1)?.id
  const latest = () => props.message.id === props.messages.at(-1)?.id
  const status = () => props.sync.session.data.session_status[props.sessionID]
  const completed = createMemo(() => siblings().findLast((message) => typeof message.time.completed === "number"))
  const error = createMemo(() => {
    const failure = siblings().find((message) => message.error && message.error.name !== "MessageAbortedError")?.error
    const value = failure?.data?.message
    return failure
      ? Timeline.unwrapErrorMessage(typeof value === "string" ? value : value == null ? "" : String(value))
      : undefined
  })
  const recap = createMemo(() => {
    if (props.sync.data.config.showRecaps === false || props.message.role !== "assistant") return
    const recaps = props.sync.session.data.info[props.sessionID]?.metadata?.turnRecaps
    if (!recaps || typeof recaps !== "object" || !Object.hasOwn(recaps, props.message.parentID)) return
    const value = (recaps as Record<string, unknown>)[props.message.parentID]
    return typeof value === "string" ? value.trim() : undefined
  })
  const files = createMemo(() => {
    const edits = tools().flatMap((tool) => webToolFiles(tool.part).map((file) => ({ ...file, tool })))
    return [...new Set(edits.map((file) => file.file))].map((file) => {
      const changes = edits.filter((edit) => edit.file === file)
      return {
        file,
        counted: changes.every((change) => change.counted),
        additions: changes.reduce((total, change) => total + change.additions, 0),
        deletions: changes.reduce((total, change) => total + change.deletions, 0),
        tools: changes.map((change) => change.tool),
      }
    })
  })
  const elapsed = () => {
    const message = props.message
    if (message.role !== "assistant") return
    if (siblings().at(-1)?.id === props.messages.at(-1)?.id && status() && status()?.type !== "idle") return
    const start = props.messages.find((item) => item.id === message.parentID)?.time.created ?? message.time.created
    const end = completed()
    return end?.time.completed ? Math.max(0, Math.round((end.time.completed - start) / 1000)) : undefined
  }
  const work = () => turnParts().some(({ part }) => part.type === "tool" || (part.type === "reasoning" && !!text(part)))
  const finalText = createMemo(() => {
    const last = props.message
    const end = completed()?.time.completed
    if (last.role !== "assistant" || end === undefined || !lastSibling()) return
    if (latest() && status() && status()?.type !== "idle") return
    for (const message of siblings().toReversed()) {
      const part = visibleParts(message).findLast((p): p is TextPart => p.type === "text" && !p.synthetic && !!text(p))
      if (part) return { message, part, completed: end }
    }
  })
  const formatDate = (time: number, weekday = false) =>
    new Intl.DateTimeFormat(language.intl(), {
      month: "short",
      day: "numeric",
      ...(weekday ? { weekday: "short" as const } : {}),
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(time)
  const workedLabel = () => {
    const seconds = elapsed()
    if (seconds === undefined) return language.t("web.thinking.active")
    const duration = seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`
    return language.t("web.subagents.workDuration", { duration })
  }
  return (
    <>
      <Show when={props.message.role === "user" && !progress()}>
        <time class="web-subagent-turn-date" dateTime={new Date(props.message.time.created).toISOString()}>
          {formatDate(props.message.time.created, true)}
        </time>
      </Show>
      <Show when={props.message.id === siblings()[0]?.id && (work() || elapsed() !== undefined)}>
        <button
          class="web-subagent-work-toggle web-turn-timing"
          aria-expanded={props.processOpen}
          disabled={!work()}
          onClick={() => {
            const open = !props.processOpen
            props.onProcessChange(open)
            if (!open) tools().forEach(({ part }) => setToolOpen(partTextKey(part), false))
          }}
        >
          <span>
            <Show when={elapsed() === undefined} fallback={workedLabel()}>
              <TextShimmer text={workedLabel()} />
            </Show>
          </span>
          <Show when={work()}>
            <Icon name={props.processOpen ? "chevron-down" : "chevron-right"} size="small" />
          </Show>
        </button>
      </Show>
      <Show
        when={
          props.message.id === siblings()[0]?.id &&
          siblings().some((message) => message.error?.name === "MessageAbortedError")
        }
      >
        <MessageDivider label={language.t("ui.message.interrupted")} />
      </Show>
      <Show when={progress()}>{(notice) => <WebTaskNotification notification={notice()} />}</Show>
      <Show when={webCompaction(props.message) && !parts().some((part) => part.type === "compaction")}>
        <WebCompactionNotice message={props.message} />
      </Show>
      <For each={progress() ? [] : parts()}>
        {(part) => (
          <>
            <Show when={memory()?.anchor === partTextKey(part)}>
              <WebMemoryNotice paths={memory()!.paths} />
            </Show>
            <Show
              when={
                !isWebMemoryNotification(part) &&
                (part.type === "text" || part.type === "file" || part.type === "compaction" || props.processOpen)
              }
            >
              <Show
                when={part.type !== "compaction" && !webCompactionFailure(part)}
                fallback={
                  <Show when={webCompactionFailure(part)} fallback={<WebCompactionNotice message={props.message} />}>
                    {(failure) => <WebCompactionFailureNotice interrupted={failure().interrupted} />}
                  </Show>
                }
              >
                <Show
                  when={props.imageGroups.get(partTextKey(part))}
                  fallback={
                    <Show
                      when={part.type === "tool" ? part : undefined}
                      fallback={
                        <Show
                          when={part.type === "reasoning" ? part : undefined}
                          fallback={
                            <Show
                              when={part.type === "text" && props.message.role === "assistant"}
                              fallback={
                                <Part
                                  part={part}
                                  message={props.message}
                                  virtualizeDiff
                                  showAssistantCopyPartID={null}
                                />
                              }
                            >
                              <div class="web-subagent-prose">
                                <Part
                                  part={part}
                                  message={props.message}
                                  virtualizeDiff
                                  showAssistantCopyPartID={null}
                                />
                              </div>
                            </Show>
                          }
                        >
                          {(reasoning) => (
                            <WebThinkingStep
                              text={text(reasoning())}
                              note={false}
                              open={toolOpen(partTextKey(part))}
                              onOpenChange={(open) => setToolOpen(partTextKey(part), open)}
                            >
                              <Part part={part} message={props.message} />
                            </WebThinkingStep>
                          )}
                        </Show>
                      }
                    >
                      {(tool) => (
                        <Show
                          when={activity(tool())}
                          fallback={
                            <Show
                              when={["read", "glob", "grep", "list"].includes(tool().tool)}
                              fallback={
                                <WebToolStep
                                  part={tool()}
                                  open={toolOpen(
                                    partTextKey(part),
                                    partDefaultOpen(
                                      tool(),
                                      settings.general.shellToolPartsExpanded(),
                                      settings.general.editToolPartsExpanded(),
                                    ) ?? false,
                                  )}
                                  onOpenChange={(open) => setToolOpen(partTextKey(part), open)}
                                  onOpenFile={() => setToolOpen(partTextKey(part), true)}
                                >
                                  <Part
                                    part={part}
                                    message={props.message}
                                    virtualizeDiff
                                    toolOpen={true}
                                    onToolOpenChange={(open) => setToolOpen(partTextKey(part), open)}
                                  />
                                </WebToolStep>
                              }
                            >
                              <WebContextGroup
                                parts={[tool()]}
                                inline
                                open={toolOpen(partTextKey(part))}
                                onOpenChange={(open) => setToolOpen(partTextKey(part), open)}
                                partOpen={(item) => toolOpen(partTextKey(item))}
                                onPartOpenChange={(item, open) => setToolOpen(partTextKey(item), open)}
                              />
                            </Show>
                          }
                        >
                          {(agent) => (
                            <WebAgentActivityLine
                              agents={[agent()]}
                              prefix={agent().label[0]}
                              suffix={agent().label[1] ?? ""}
                              onOpen={(target) => data.navigateToSession?.(target)}
                            />
                          )}
                        </Show>
                      )}
                    </Show>
                  }
                >
                  {(images) => (
                    <Show when={images().length}>
                      <WebImageActivity
                        images={images()}
                        open={toolOpen(partTextKey(part))}
                        onOpenChange={(open) => setToolOpen(partTextKey(part), open)}
                        sent={
                          props.message.role === "user" &&
                          !props.messages.some(
                            (reply) =>
                              reply.role === "assistant" && reply.parentID === props.message.id && !reply.error,
                          )
                        }
                      />
                    </Show>
                  )}
                </Show>
              </Show>
            </Show>
          </>
        )}
      </For>
      <Show when={props.message.id === siblings().at(-1)?.id && files().length}>
        <div class="web-subagent-changes" data-component="subagent-changes">
          <header>
            <span class="web-subagent-changes-icon">
              <WebSessionCardIcon kind="changes" />
            </span>
            <div class="web-subagent-changes-title">
              <strong>{language.t("web.subagents.changedFiles", { count: files().length })}</strong>
              <Show when={files().every((file) => file.counted)}>
                <DiffChanges changes={files()} />
              </Show>
            </div>
            <button
              aria-expanded={!!state.change}
              onClick={() => setState("change", state.change ? "" : files()[0].file)}
            >
              {language.t("web.subagents.viewChanges")}
            </button>
          </header>
          <For each={state.files ? files() : files().slice(0, 3)}>
            {(file) => (
              <button
                class="web-subagent-change-file"
                title={file.file}
                aria-label={file.file}
                aria-expanded={state.change === file.file}
                onClick={() => setState("change", state.change === file.file ? "" : file.file)}
              >
                <span>{file.file}</span>
                <Show when={file.counted}>
                  <DiffChanges changes={file} />
                </Show>
              </button>
            )}
          </For>
          <Show when={files().length > 3}>
            <button class="web-subagent-changes-more" onClick={() => setState("files", (value) => !value)}>
              {language.t(state.files ? "web.sessionCard.showLess" : "web.subagents.showMore", {
                count: files().length - 3,
              })}
            </button>
          </Show>
          <Show when={files().find((file) => file.file === state.change)}>
            {(file) => (
              <Show when={file().file} keyed>
                {(path) => (
                  <div class="web-subagent-change-diff">
                    <For each={file().tools}>
                      {(tool) => (
                        <Show when={webToolFiles(tool.part).find((entry) => entry.file === path)}>
                          {(change) => <WebEditDiff file={change()} />}
                        </Show>
                      )}
                    </For>
                  </div>
                )}
              </Show>
            )}
          </Show>
        </div>
      </Show>
      <Show when={lastSibling() && error()}>{(message) => <WebTurnError text={message()} />}</Show>
      <Show when={finalText() && recap()}>
        {(text) => (
          <p class="web-subagent-recap">
            {language.t("web.turnRecap")} · {text()}
          </p>
        )}
      </Show>
      <Show when={finalText()}>
        {(final) => (
          <div class="web-subagent-turn-footer" data-copy-part={final().part.id}>
            <TextPartActions
              part={final().part}
              message={final().message}
              useV2Actions={settings.general.newLayoutDesigns()}
              turnDurationMs={(elapsed() ?? 0) * 1000}
            />
            <time dateTime={new Date(final().completed).toISOString()}>{formatDate(final().completed)}</time>
          </div>
        )}
      </Show>
      <Show when={latest()}>
        <WebSubagentTurnState sync={props.sync} sessionID={props.sessionID} messages={props.messages} />
      </Show>
    </>
  )
}

export function WebSubagentTurnState(props: { sync: ServerSync; sessionID: string; messages: Message[] }) {
  const status = () => props.sync.session.data.session_status[props.sessionID] ?? { type: "idle" as const }
  const progress = createMemo(() => {
    const value = props.sync.session.data.session_compaction?.[props.sessionID]
    return value?.status !== "interrupted" ? value : undefined
  })
  const dismiss = () => props.sync.session.set("session_compaction", props.sessionID, undefined)
  createEffect(() => {
    const value = progress()
    if (
      value?.status === "completed" &&
      props.messages.some((message) => message.id === value.messageID && webCompaction(message))
    )
      dismiss()
  })
  const heading = createMemo(() => {
    const message = props.messages.at(-1)
    if (message?.role !== "assistant" || message.time.completed || message.error) return
    const reasoning = props.sync.session
      .parts(message.id)
      .findLast((part): part is ReasoningPart => part.type === "reasoning" && part.time.end === undefined)
    if (!reasoning) return
    const text = readPartText(props.sync.session.data.part_text_accum_delta, reasoning)
    return Timeline.reasoningHeading(text) || text.trim().split(/\r?\n/)[0] || undefined
  })
  return (
    <Show
      when={progress()}
      fallback={
        <>
          <Show when={status().type === "busy"}>
            <WebTurnThinking text={heading()} />
          </Show>
          <SessionRetry status={status()} />
        </>
      }
    >
      {(value) => (
        <div data-slot="session-turn-thinking">
          <WebCompactionProgressView value={value()} dismiss={dismiss} />
        </div>
      )}
    </Show>
  )
}
