import { createEffect, createMemo, createUniqueId, For, on, onCleanup, Show, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import type { Part, ToolPart } from "@stodex-ai/sdk/v2"
import { getToolInfo, type PartGroup } from "@stodex-ai/session-ui/message-part"
import { useLanguage } from "@/context/language"
import { useI18n } from "@stodex-ai/ui/context/i18n"
import { Icon } from "@stodex-ai/ui/icon"
import { IconButtonV2 } from "@stodex-ai/ui/v2/icon-button-v2"
import { TooltipV2 } from "@stodex-ai/ui/v2/tooltip-v2"
import { showToast } from "@/utils/toast"

// CodeBuddy's assistant-process interaction, with Stodex part groups as its data source.
export function WebProcessGroup(props: {
  groups: PartGroup[]
  part: (messageID: string, partID: string) => Part | undefined
  render: (group: PartGroup) => JSX.Element
  busy: boolean
  open?: boolean
  onOpenChange: (value: boolean | undefined) => void
}) {
  const language = useLanguage()
  const id = createUniqueId()
  const [state, setState] = createStore({ elapsed: 0, baseline: 0, mounted: false })
  let header: HTMLButtonElement | undefined
  let content: HTMLDivElement | undefined
  const parts = createMemo(() =>
    props.groups.flatMap((group) =>
      (group.type === "context" ? group.refs : [group.ref]).flatMap(
        (ref) => props.part(ref.messageID, ref.partID) ?? [],
      ),
    ),
  )
  const duration = createMemo(() =>
    Math.round(
      parts().reduce(
        (total, part) =>
          part.type === "reasoning" && part.time.end ? total + Math.max(0, part.time.end - part.time.start) : total,
        0,
      ) / 1000,
    ),
  )
  // A tool may fail and be retried successfully. Its error belongs to that step;
  // this header reports whether the process is still running.
  const open = () => props.open ?? props.busy
  const seconds = () => (props.busy ? Math.max(duration(), state.baseline + state.elapsed) : duration())
  createEffect(() => {
    if (open()) {
      setState("mounted", true)
      return
    }
    if (content?.contains(document.activeElement)) header?.focus({ preventScroll: true })
  })
  createEffect(
    on(
      () => props.busy,
      () => props.onOpenChange(undefined),
      { defer: true },
    ),
  )
  createEffect(
    on(
      () => props.busy,
      (busy) => {
        setState({ elapsed: 0, baseline: duration() })
        if (!busy) return
        const start = Date.now()
        const timer = setInterval(() => setState("elapsed", Math.round((Date.now() - start) / 1000)), 1000)
        onCleanup(() => clearInterval(timer))
      },
    ),
  )

  return (
    <section class="assistant-process" data-active={props.busy}>
      <button
        ref={header}
        type="button"
        class="assistant-process-header"
        aria-expanded={open()}
        aria-controls={id}
        onClick={() => props.onOpenChange(!open())}
      >
        <DisclosureChevron />
        <span class="assistant-process-title">
          {language.t(props.busy ? "web.thinking.active" : "web.thinking.done")}
        </span>
        <Show when={props.busy}>
          <span class="web-thinking-dot" aria-hidden="true" />
        </Show>
        <Show when={seconds() > 0}>
          <span class="assistant-process-meta">· {language.t("web.thinking.seconds", { count: seconds() })}</span>
        </Show>
        <span class="assistant-process-meta">· {language.t("web.thinking.steps", { count: props.groups.length })}</span>
      </button>
      <div class="assistant-process-steps-outer" classList={{ expanded: open() }}>
        <Show when={state.mounted}>
          <div ref={content} id={id} class="assistant-process-steps" aria-hidden={!open()} inert={!open()}>
            <For each={props.groups}>{(group) => <div class="assistant-process-step">{props.render(group)}</div>}</For>
          </div>
        </Show>
      </div>
    </section>
  )
}

export function WebThinkingStep(props: {
  text: string
  note: boolean
  open: boolean
  onOpenChange: (value: boolean) => void
  children: JSX.Element
}) {
  const language = useLanguage()
  const id = createUniqueId()
  return (
    <div class="assistant-process-thinking">
      <button
        type="button"
        class="assistant-process-step-label"
        aria-expanded={props.open}
        aria-controls={id}
        onClick={() => props.onOpenChange(!props.open)}
      >
        <DisclosureChevron />
        <span class="assistant-process-step-tag">
          {language.t(props.note ? "web.thinking.note" : "web.thinking.label")}
        </span>
        <span class="assistant-process-step-preview">
          {props.text
            .replace(/[`*_#>]+/g, "")
            .replace(/\s+/g, " ")
            .trim()}
        </span>
      </button>
      <Show when={props.open}>
        <div id={id} class="assistant-process-message">
          {props.children}
        </div>
      </Show>
    </div>
  )
}

export function WebContextGroup(props: {
  parts: ToolPart[]
  open: boolean
  onOpenChange: (value: boolean) => void
  partOpen: (id: string) => boolean
  onPartOpenChange: (id: string, value: boolean) => void
}) {
  const id = createUniqueId()
  const groups = createMemo(() =>
    [...new Set(props.parts.map((part) => part.tool))]
      .map((tool) => {
        const parts = props.parts.filter((part) => part.tool === tool)
        return `${getToolInfo(tool).title} ×${parts.length}`
      })
      .join(" · "),
  )
  return (
    <div class="web-context-group">
      <button
        type="button"
        class="web-tool-row"
        aria-expanded={props.open}
        aria-controls={id}
        onClick={() => props.onOpenChange(!props.open)}
      >
        <DisclosureChevron />
        <Icon name="glasses" size="small" />
        <span>{groups()}</span>
      </button>
      <Show when={props.open}>
        <div id={id} class="web-context-steps">
          <For each={props.parts}>
            {(part) => {
              const info = createMemo(() => getToolInfo(part.tool, part.state.input))
              const output = () => {
                const value = part.state
                if (value.status === "error") return value.error
                if (value.status !== "completed") return ""
                if (part.tool !== "read") return value.output
                return (
                  value.output
                    .match(
                      /^<path>[^\n]*<\/path>\r?\n<type>file<\/type>\r?\n<content>\r?\n([\s\S]*?)\r?\n<\/content>/,
                    )?.[1]
                    .trim() ?? value.output
                )
              }
              const title = () =>
                `${info().title} ${part.state.input.filePath ?? part.state.input.path ?? info().subtitle ?? ""}`
              return (
                <div class="web-tool-step" data-timeline-part-id={part.id}>
                  <button
                    type="button"
                    class="web-tool-row"
                    aria-expanded={props.partOpen(part.id)}
                    onClick={() => props.onPartOpenChange(part.id, !props.partOpen(part.id))}
                    title={title()}
                  >
                    <DisclosureChevron />
                    <Icon name={info().icon} size="small" />
                    <span>{title()}</span>
                  </button>
                  <Show when={props.partOpen(part.id)}>
                    <div class="web-tool-output">
                      <WebToolActions input={part.state.input} output={output()} />
                      <pre data-scrollable tabIndex={0}>
                        {part.state.status === "completed"
                          ? output()
                          : output() || JSON.stringify(part.state.input, null, 2)}
                      </pre>
                      <Show when={part.state.status === "completed" && part.state.metadata.type === "text-page"}>
                        <pre data-component="tool-output-metadata">
                          {JSON.stringify(
                            part.state.status === "completed"
                              ? {
                                  offset: part.state.metadata.offset,
                                  truncated: part.state.metadata.truncated,
                                  next: part.state.metadata.next,
                                }
                              : {},
                            null,
                            2,
                          )}
                        </pre>
                      </Show>
                    </div>
                  </Show>
                </div>
              )
            }}
          </For>
        </div>
      </Show>
    </div>
  )
}

export function WebToolStep(props: {
  part: ToolPart
  open: boolean
  onOpenChange: (open: boolean) => void
  children: JSX.Element
}) {
  const id = createUniqueId()
  const info = createMemo(() => getToolInfo(props.part.tool, props.part.state.input))
  const title = () => {
    const input = props.part.state.input
    if (props.part.tool === "bash") return String(input.description || input.command || info().title)
    return `${info().title} ${input.filePath ?? info().subtitle ?? ""}`.trim()
  }
  return (
    <div data-component="web-tool-step" data-tool-part-id={props.part.id}>
      <button
        type="button"
        class="web-tool-row"
        aria-expanded={props.open}
        aria-controls={id}
        title={title()}
        onClick={() => props.onOpenChange(!props.open)}
      >
        <DisclosureChevron />
        <Icon name={info().icon} size="small" />
        <span>{title()}</span>
      </button>
      <Show when={props.open}>
        <div id={id} class="web-tool-detail">
          <WebToolActions
            input={props.part.state.input}
            output={
              props.part.state.status === "completed"
                ? props.part.state.output
                : props.part.state.status === "error"
                  ? props.part.state.error
                  : ""
            }
          />
          {props.children}
          <Show when={props.part.tool === "task" && props.part.state.status === "completed" && props.part.state.output}>
            {(output) => (
              <div class="web-tool-output" data-component="tool-output">
                <pre data-scrollable>{output()}</pre>
              </div>
            )}
          </Show>
        </div>
      </Show>
    </div>
  )
}

function DisclosureChevron() {
  return (
    <span class="web-disclosure-chevron" aria-hidden="true">
      <Icon name="chevron-right" size="small" />
    </span>
  )
}

function WebToolActions(props: { input: Record<string, unknown>; output: string }) {
  const language = useLanguage()
  const i18n = useI18n()
  const [state, setState] = createStore<{ copied?: "parameters" | "result" }>({})
  let timer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(timer))
  return (
    <div class="web-tool-actions">
      <For each={["parameters", "result"] as const}>
        {(kind) => {
          const label = () =>
            state.copied === kind
              ? i18n.t("ui.message.copied")
              : language.t(kind === "parameters" ? "web.tool.copyParameters" : "web.tool.copyResult")
          return (
            <TooltipV2 value={label()} placement="top">
              <IconButtonV2
                variant="ghost-muted"
                icon={<Icon name={state.copied === kind ? "check" : "copy"} size="small" />}
                aria-label={label()}
                disabled={kind === "result" && !props.output}
                onClick={() =>
                  void navigator.clipboard
                    .writeText(kind === "parameters" ? JSON.stringify(props.input, null, 2) : props.output)
                    .then(() => {
                      clearTimeout(timer)
                      setState("copied", kind)
                      timer = setTimeout(() => setState("copied", undefined), 2000)
                    })
                    .catch((error: unknown) =>
                      showToast({
                        title: label(),
                        description: error instanceof Error ? error.message : String(error),
                      }),
                    )
                }
              />
            </TooltipV2>
          )
        }}
      </For>
    </div>
  )
}
