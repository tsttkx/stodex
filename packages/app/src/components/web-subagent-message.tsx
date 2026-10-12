import { createMemo, For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import type { Message, ToolPart } from "@stodex-ai/sdk/v2"
import { Part } from "@stodex-ai/session-ui/message-part"
import { Icon } from "@stodex-ai/ui/icon"
import { DiffChanges } from "@stodex-ai/ui/diff-changes"
import type { ServerSync } from "@/context/server-sync"
import { useLanguage } from "@/context/language"
import { visibleRevertParts } from "@/utils/session-revert"
import { WebToolStep, WebThinkingStep, webToolFiles } from "@/pages/session/timeline/web-process-group"

export function WebSubagentMessage(props: {
  message: Message
  messages: Message[]
  sync: ServerSync
  sessionID: string
  processOpen: boolean
  onProcessChange: (open: boolean) => void
  toolState?: Record<string, boolean>
  onToolChange?: (id: string, open: boolean) => void
}) {
  const language = useLanguage()
  const [state, setState] = createStore({ tools: {} as Record<string, boolean>, files: false, change: "" })
  const toolOpen = (id: string) => !!(props.toolState ?? state.tools)[id]
  const setToolOpen = (id: string, open: boolean) =>
    props.onToolChange ? props.onToolChange(id, open) : setState("tools", id, open)
  const parts = createMemo(() =>
    visibleRevertParts(
      props.sync.session.parts(props.message.id),
      props.message.id,
      props.sync.session.data.info[props.sessionID]?.revert,
    ),
  )
  const siblings = createMemo(() => {
    const message = props.message
    return message.role === "assistant"
      ? props.messages.filter((item) => item.role === "assistant" && item.parentID === message.parentID)
      : []
  })
  const tools = createMemo(() =>
    siblings().flatMap((message) =>
      visibleRevertParts(
        props.sync.session.parts(message.id),
        message.id,
        props.sync.session.data.info[props.sessionID]?.revert,
      )
        .filter((part): part is ToolPart => part.type === "tool")
        .map((part) => ({ part, message })),
    ),
  )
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
    const start = props.messages.find((item) => item.id === message.parentID)?.time.created ?? message.time.created
    const end = siblings().at(-1)
    return end?.role === "assistant" && end.time.completed
      ? Math.max(0, Math.round((end.time.completed - start) / 1000))
      : undefined
  }
  const work = () =>
    siblings().some((message) =>
      props.sync.session.parts(message.id).some((part) => part.type === "reasoning" || part.type === "tool"),
    )
  const copyPartID = createMemo(
    () =>
      siblings()
        .flatMap((message) => props.sync.session.parts(message.id))
        .findLast((part) => part.type === "text" && !!part.text.trim() && !part.synthetic)?.id ?? null,
  )
  return (
    <>
      <Show when={props.message.id === siblings()[0]?.id && (work() || elapsed() !== undefined)}>
        <button
          class="web-subagent-work-toggle"
          aria-expanded={props.processOpen}
          disabled={!work()}
          onClick={() => props.onProcessChange(!props.processOpen)}
        >
          <span>
            {elapsed() !== undefined
              ? language.t("web.subagents.worked", { seconds: elapsed()! })
              : language.t("web.thinking.active")}
          </span>
          <Show when={work()}>
            <Icon name={props.processOpen ? "chevron-down" : "chevron-right"} size="small" />
          </Show>
        </button>
      </Show>
      <For each={parts()}>
        {(part) => (
          <Show when={part.type === "text" || part.type === "file" || props.processOpen}>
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
                          showAssistantCopyPartID={copyPartID()}
                        />
                      }
                    >
                      <div class="web-subagent-prose">
                        <Part
                          part={part}
                          message={props.message}
                          virtualizeDiff
                          showAssistantCopyPartID={copyPartID()}
                        />
                        <Show
                          when={
                            part.id === copyPartID() &&
                            props.message.role === "assistant" &&
                            props.message.time.completed
                          }
                        >
                          {(completed) => (
                            <time dateTime={new Date(completed()).toISOString()}>
                              {new Date(completed()).toLocaleTimeString(language.intl(), {
                                hour: "2-digit",
                                minute: "2-digit",
                              })}
                            </time>
                          )}
                        </Show>
                      </div>
                    </Show>
                  }
                >
                  {(reasoning) => (
                    <WebThinkingStep
                      text={reasoning().text}
                      note={false}
                      open={toolOpen(part.id)}
                      onOpenChange={(open) => setToolOpen(part.id, open)}
                    >
                      <Part part={part} message={props.message} />
                    </WebThinkingStep>
                  )}
                </Show>
              }
            >
              {(tool) => (
                <WebToolStep
                  part={tool()}
                  open={toolOpen(part.id)}
                  onOpenChange={(open) => setToolOpen(part.id, open)}
                  onOpenFile={() => setToolOpen(part.id, true)}
                >
                  <Part
                    part={part}
                    message={props.message}
                    virtualizeDiff
                    toolOpen={true}
                    onToolOpenChange={(open) => setToolOpen(part.id, open)}
                  />
                </WebToolStep>
              )}
            </Show>
          </Show>
        )}
      </For>
      <Show when={props.message.id === siblings().at(-1)?.id && files().length}>
        <div class="web-subagent-changes" data-component="subagent-changes">
          <header>
            <Icon name="review" size="small" />
            <strong>{language.t("web.subagents.changedFiles", { count: files().length })}</strong>
            <button onClick={() => setState("change", state.change ? "" : files()[0].file)}>
              {language.t("web.subagents.viewChanges")}
            </button>
          </header>
          <For each={state.files ? files() : files().slice(0, 3)}>
            {(file) => (
              <button
                class="web-subagent-change-file"
                title={file.file}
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
                      {(tool) => {
                        const selected = createMemo(() => {
                          const part = tool.part
                          if (part.state.status !== "completed" || !Array.isArray(part.state.metadata.files))
                            return part
                          return {
                            ...part,
                            state: {
                              ...part.state,
                              metadata: {
                                ...part.state.metadata,
                                files: part.state.metadata.files.filter((entry: unknown) => {
                                  if (!entry || typeof entry !== "object") return false
                                  const record = entry as Record<string, unknown>
                                  return (
                                    (record.file ?? record.relativePath ?? record.movePath ?? record.filePath) === path
                                  )
                                }),
                              },
                            },
                          }
                        })
                        return <Part part={selected()} message={tool.message} virtualizeDiff defaultOpen={true} />
                      }}
                    </For>
                  </div>
                )}
              </Show>
            )}
          </Show>
        </div>
      </Show>
    </>
  )
}
