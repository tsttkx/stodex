import { createEffect, createMemo, createUniqueId, For, on, onCleanup, Show, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { Dynamic } from "solid-js/web"
import { useFileComponent } from "@stodex-ai/ui/context/file"
import { resolveFileDiff } from "@stodex-ai/session-ui/session-diff"
import type { Part, ToolPart } from "@stodex-ai/sdk/v2"
import { getToolInfo, type PartGroup } from "@stodex-ai/session-ui/message-part"
import { useLanguage } from "@/context/language"
import { useI18n } from "@stodex-ai/ui/context/i18n"
import { Icon } from "@stodex-ai/ui/icon"
import { IconButtonV2 } from "@stodex-ai/ui/v2/icon-button-v2"
import { TooltipV2 } from "@stodex-ai/ui/v2/tooltip-v2"
import { TextShimmer } from "@stodex-ai/ui/text-shimmer"
import { Markdown } from "@stodex-ai/session-ui/markdown"
import { showToast } from "@/utils/toast"
import { DiffChanges } from "@stodex-ai/ui/diff-changes"
import { WebSessionCardIcon } from "@/components/web-session-card-icon"
import { webToolFiles } from "./web-tool-files"
export { webToolFiles } from "./web-tool-files"

// Compact activity summaries keep tool detail separate from visible narration.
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
  const tools = createMemo(() => parts().filter((part): part is ToolPart => part.type === "tool"))
  const activeTool = createMemo(() => props.busy
    ? tools().findLast((part) => part.state.status === "running" || part.state.status === "pending")
    : undefined)
  const summary = createMemo(() => {
    const categories = new Map<string, number>()
    const edited = new Set<string>()
    tools().forEach((part) => {
      const category =
        part.tool === "bash"
          ? "commands"
          : ["read", "glob", "grep", "list"].includes(part.tool)
            ? "files"
            : ["write", "edit", "apply_patch"].includes(part.tool)
              ? "edits"
              : part.tool
      if (category === "edits") {
        webToolFiles(part).forEach((file) => edited.add(file.file))
        categories.set(category, edited.size)
        return
      }
      categories.set(category, (categories.get(category) ?? 0) + 1)
    })
    return [...categories]
      .map(([category, count]) => {
        if (category === "commands") return language.t("web.activity.commands", { count })
        if (category === "files") return language.t("web.activity.files", { count })
        if (category === "edits") return language.t("web.activity.edits", { count })
        return `${getToolInfo(category).title} · ${count}`
      })
      .join(" · ")
  })
  // A tool may fail and be retried successfully. Its error belongs to that step;
  // this header reports whether the process is still running.
  const open = () => props.open ?? false
  const seconds = () => (props.busy ? Math.max(duration(), state.baseline + state.elapsed) : duration())
  createEffect(() => {
    if (open()) {
      setState("mounted", true)
      return
    }
    if (content?.contains(document.activeElement)) header?.focus({ preventScroll: true })
  })
  // An explicit disclosure choice survives execution state changes.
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
        <Show when={activeTool() ?? (!props.busy ? tools()[0] : undefined)}>
          {(tool) => <WebActivityIcon tool={tool().tool} />}
        </Show>
        <span class="assistant-process-title">
          <Show when={props.busy} fallback={summary() || language.t("web.thinking.done")}>
            <TextShimmer text={activeTool() ? toolSummary(activeTool()!, language) : language.t("web.thinking.active")} />
          </Show>
        </span>
        <Show when={!tools().length && seconds() > 0}>
          <span class="assistant-process-meta">· {language.t("web.thinking.seconds", { count: seconds() })}</span>
        </Show>
        <DisclosureChevron />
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
        <span class="assistant-process-step-tag">
          {language.t(props.note ? "web.thinking.note" : "web.thinking.label")}
        </span>
        <DisclosureChevron />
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
  inline?: boolean
  open: boolean
  onOpenChange: (value: boolean) => void
  partOpen: (part: ToolPart) => boolean
  onPartOpenChange: (part: ToolPart, value: boolean) => void
}) {
  const language = useLanguage()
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
      <Show when={!props.inline}>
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
      </Show>
      <Show when={props.inline || props.open}>
        <div id={id} class="web-context-steps">
          <For each={props.parts}>
            {(part) => {
              const outputID = createUniqueId()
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
              const title = () => toolSummary(part, language)
              return (
                <div class="web-tool-step" data-timeline-part-id={part.id}>
                  <button
                    type="button"
                    class="web-tool-row"
                    aria-expanded={props.partOpen(part)}
                    aria-controls={outputID}
                    onClick={() => props.onPartOpenChange(part, !props.partOpen(part))}
                    title={title()}
                  >
                    <DisclosureChevron />
                    <WebActivityIcon tool={part.tool} />
                    <span>{title()}</span>
                  </button>
                  <Show when={props.partOpen(part)}>
                    <div id={outputID} class="web-tool-output">
                      <WebToolActions input={part.state.input} output={output()} />
                      <pre data-scrollable tabIndex={0}>
                        {part.state.status === "completed"
                          ? output()
                          : output() || JSON.stringify(part.state.input, null, 2)}
                      </pre>
                      <Show when={part.state.status === "completed" && part.state.metadata.type === "text-page"}>
                        <div class="web-read-pagination" data-component="tool-output-metadata">
                          <Show
                            when={part.state.status === "completed" && typeof part.state.metadata.offset === "number"}
                          >
                            <span>
                              {language.t("web.tool.readOffset", {
                                offset: part.state.status === "completed" ? Number(part.state.metadata.offset) : 0,
                              })}
                            </span>
                          </Show>
                          <Show when={part.state.status === "completed" && part.state.metadata.truncated === true}>
                            <span>{language.t("web.tool.readTruncated")}</span>
                          </Show>
                          <Show
                            when={part.state.status === "completed" && typeof part.state.metadata.next === "number"}
                          >
                            <span>
                              {language.t("web.tool.readNext", {
                                offset: part.state.status === "completed" ? Number(part.state.metadata.next) : 0,
                              })}
                            </span>
                          </Show>
                        </div>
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
  onOpenFile?: (file: string) => void
  onContentRendered?: () => void
  children: JSX.Element
}) {
  const language = useLanguage()
  const id = createUniqueId()
  const [state, setState] = createStore({ mounted: false, files: {} as Record<string, boolean> })
  let header: HTMLButtonElement | undefined
  let content: HTMLDivElement | undefined
  createEffect(() => {
    if (props.open) {
      setState("mounted", true)
      return
    }
    if (content?.contains(document.activeElement)) header?.focus({ preventScroll: true })
  })
  const files = createMemo(() => webToolFiles(props.part))
  const title = () => toolSummary(props.part, language)
  const rawOutput = createMemo(() => {
    const state = props.part.state
    // These legacy renderers omit the fetched body or reduce search results to URLs.
    if (["webfetch", "websearch"].includes(props.part.tool) && state.status === "completed")
      return state.output || language.t("web.tool.noOutput")
    if ((state.status === "pending" || state.status === "running") &&
      !["bash", "task", "skill", "write", "edit", "apply_patch"].includes(props.part.tool))
      return state.status === "running" && typeof state.metadata?.output === "string" && state.metadata.output
        ? state.metadata.output
        : JSON.stringify(state.input, null, 2)
  })
  return (
    <Show
      when={files().length > 0}
      fallback={
        <div data-component="web-tool-step" data-tool-part-id={props.part.id} data-edit={files().length > 0}>
          <div class="web-tool-heading" data-files={files().length > 0}>
            <button
              ref={header}
              type="button"
              class="web-tool-row"
              aria-expanded={props.open}
              aria-controls={id}
              title={title()}
              onClick={() => props.onOpenChange(!props.open)}
            >
              <DisclosureChevron />
              <WebActivityIcon tool={props.part.tool} />
              <span>{title()}</span>
            </button>
          </div>
          <Show when={state.mounted}>
            <div
              ref={content}
              id={id}
              class="web-tool-detail"
              classList={{ "web-shell-detail": props.part.tool === "bash" }}
              hidden={!props.open}
              aria-hidden={!props.open}
              inert={!props.open}
            >
              <Show when={props.part.tool === "bash"}>
                <div class="web-shell-title">Shell</div>
              </Show>
              <Show when={props.part.tool !== "bash"}>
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
              </Show>
              <Show when={rawOutput()} fallback={props.children}>
                {(output) => (
                  <div class="web-tool-output" data-component="tool-output">
                    <Show when={props.part.tool === "webfetch" && typeof props.part.state.input.url === "string" && /^https?:\/\//i.test(props.part.state.input.url)}>
                      <a class="web-tool-source-link" href={String(props.part.state.input.url)} target="_blank" rel="noopener noreferrer">
                        {String(props.part.state.input.url)}
                      </a>
                    </Show>
                    <Show when={props.part.tool === "websearch" && props.part.state.status === "completed"} fallback={<pre data-scrollable tabIndex={0}>{output()}</pre>}>
                      <div class="web-search-result" data-scrollable tabIndex={0}><Markdown text={output()} /></div>
                    </Show>
                  </div>
                )}
              </Show>
              <Show when={props.part.tool === "bash" && props.part.state.status === "completed"}>
                <Show
                  when={
                    props.part.state.status === "completed" &&
                    !props.part.state.output &&
                    !props.part.state.metadata.output
                  }
                >
                  <p class="web-shell-empty">{language.t("web.tool.noOutput")}</p>
                </Show>
                <Show
                  when={
                    props.part.state.status === "completed" &&
                    typeof (props.part.state.metadata.exit ?? props.part.state.metadata.exitCode) === "number"
                  }
                >
                  <div class="web-shell-exit">
                    {language.t("web.tool.exitCode", {
                      code:
                        props.part.state.status === "completed"
                          ? Number(props.part.state.metadata.exit ?? props.part.state.metadata.exitCode)
                          : 0,
                    })}
                  </div>
                </Show>
              </Show>
              <Show
                when={props.part.tool === "task" && props.part.state.status === "completed" && props.part.state.output}
              >
                {(output) => (
                  <div class="web-tool-output" data-component="tool-output">
                    <pre data-scrollable>{output()}</pre>
                  </div>
                )}
              </Show>
            </div>
          </Show>
        </div>
      }
    >
      <div data-component="web-edit-files" data-tool-part-id={props.part.id}>
        <For each={files()}>
          {(file) => (
            <WebEditFile
              file={file}
              created={
                props.part.tool === "write" && props.part.state.status === "completed" &&
                (props.part.state.metadata.type === "create" || props.part.state.metadata.originalFile === null)
              }
              open={files().length === 1 ? props.open : state.files[file.file] === true}
              onOpenChange={(open) =>
                files().length === 1 ? props.onOpenChange(open) : setState("files", file.file, open)
              }
              onOpenFile={props.onOpenFile}
              onContentRendered={props.onContentRendered}
            />
          )}
        </For>
      </div>
    </Show>
  )
}

function WebEditFile(props: {
  file: ReturnType<typeof webToolFiles>[number]
  created: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  onOpenFile?: (file: string) => void
  onContentRendered?: () => void
}) {
  const language = useLanguage()
  const component = useFileComponent()
  const id = createUniqueId()
  const diff = createMemo(() => (props.open ? resolveFileDiff(props.file) : undefined))
  const changes = createMemo(() =>
    props.file.counted ? props.file : diff()?.hunks.reduce(
      (total, hunk) => ({ additions: total.additions + hunk.additionCount, deletions: total.deletions + hunk.deletionCount }),
      { additions: 0, deletions: 0 },
    ),
  )
  return (
    <div data-component="web-tool-step" data-edit="true" data-edit-file={props.file.file}>
      <div class="web-tool-heading" data-files="true">
        <button
          type="button"
          class="web-tool-row"
          aria-expanded={props.open}
          aria-controls={id}
          title={props.file.file}
          onClick={() => props.onOpenChange(!props.open)}
        >
          <WebActivityIcon tool="edit" />
          <span>{language.t(props.created ? "web.activity.fileCreated" : "web.activity.fileEdited")}</span>
          <DisclosureChevron />
        </button>
        <Show when={!props.open}>
          <span class="web-activity-change">
          <button
            type="button"
            class="web-activity-file"
            title={props.file.file}
            onClick={() => props.onOpenFile?.(props.file.file)}
          >
            {props.file.file.split(/[\\/]/).at(-1)}
          </button>
          <Show when={props.file.counted}>
            <DiffChanges changes={props.file} />
          </Show>
          </span>
        </Show>
      </div>
      <Show when={props.open}>
        <div id={id} class="web-tool-detail web-edit-detail">
          <div class="web-edit-file-title">
            <span title={props.file.file}>{props.file.file}</span>
            <Show when={changes()}>
              {(changes) => <DiffChanges changes={changes()} />}
            </Show>
            <WebToolActions resultOnly input={{}} output={props.file.patch ?? props.file.after ?? ""} />
          </div>
          <div class="web-edit-diff-scroll" data-scrollable tabIndex={0}>
            <Dynamic
              component={component}
              mode="diff"
              diffStyle="unified"
              overflow="scroll"
              fileDiff={diff()!}
              virtualize={false}
              onRendered={props.onContentRendered}
            />
          </div>
        </div>
      </Show>
    </div>
  )
}

function WebActivityIcon(props: { tool: string }) {
  const kind = () => {
    if (["edit", "write", "apply_patch"].includes(props.tool)) return "edit" as const
    if (props.tool === "bash") return "terminal" as const
    if (["webfetch", "websearch"].includes(props.tool)) return "preview" as const
  }
  return (
    <Show when={kind()} fallback={<Icon name={getToolInfo(props.tool).icon} size="small" />}>
      {(kind) => <WebSessionCardIcon kind={kind()} />}
    </Show>
  )
}

function toolSummary(part: ToolPart, language: ReturnType<typeof useLanguage>, files = false) {
  const state = part.state
  const input = state.input
  const info = getToolInfo(part.tool, input)
  const description = [input.description, input.title].find(
    (value): value is string => typeof value === "string" && !!value.trim(),
  )
  const path = [input.filePath, input.path, info.subtitle].find(
    (value): value is string => typeof value === "string" && !!value,
  )
  const status = state.status === "completed" ? "done" : state.status === "error" ? "failed" : "running"
  if (part.tool === "bash") {
    const detail = description || (typeof input.command === "string" ? input.command : info.title)
    if (state.status === "completed")
      return language.t("web.activity.commandDone", {
        seconds: Math.max(0, Math.round((state.time.end - state.time.start) / 1000)),
        detail,
      })
    return language.t(`web.activity.command.${status === "failed" ? "failed" : "running"}`, { detail })
  }
  if (["write", "edit", "apply_patch"].includes(part.tool)) {
    return language.t(`web.activity.edit.${status}`, { detail: files ? "" : path || description || "" }).trim()
  }
  if (["read", "glob", "grep", "list"].includes(part.tool)) {
    const action = part.tool === "read" ? "read" : part.tool === "grep" ? "search" : "find"
    const detail =
      description || [input.pattern, path].filter((value) => typeof value === "string" && value).join(" · ")
    return language.t(`web.activity.${action}.${status}`, { detail }).trim()
  }
  const detail =
    description ||
    [input.subject, input.taskId, input.task_id, path].filter((value) => typeof value === "string" && value).join(" · ")
  return language.t(`web.activity.tool.${status}`, { tool: info.title, detail: detail ? ` · ${detail}` : "" })
}

function DisclosureChevron() {
  return (
    <span class="web-disclosure-chevron" aria-hidden="true">
      <Icon name="chevron-right" size="small" />
    </span>
  )
}

function WebToolActions(props: { input: Record<string, unknown>; output: string; resultOnly?: boolean }) {
  const language = useLanguage()
  const i18n = useI18n()
  const [state, setState] = createStore<{ copied?: "parameters" | "result" }>({})
  let timer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(timer))
  return (
    <div class="web-tool-actions">
      <For each={props.resultOnly ? (["result"] as const) : (["parameters", "result"] as const)}>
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
