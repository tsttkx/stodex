import { DisclosurePanel } from "@/components/disclosure-panel"
import { createEffect, createMemo, createUniqueId, For, Match, on, onCleanup, Show, Switch, untrack, type Accessor, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { Dynamic } from "solid-js/web"
import { useFileComponent } from "@stodex-ai/ui/context/file"
import { useFileLink } from "@stodex-ai/session-ui/context/file-link"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { ImagePreview } from "@stodex-ai/ui/image-preview"
import { resolveFileDiff } from "@stodex-ai/session-ui/session-diff"
import type { Part, ToolPart } from "@stodex-ai/sdk/v2"
import { getToolInfo, ToolRegistry, type PartGroup } from "@stodex-ai/session-ui/message-part"
import { useLanguage } from "@/context/language"
import { useI18n } from "@stodex-ai/ui/context/i18n"
import { Icon } from "@stodex-ai/ui/icon"
import { IconButtonV2 } from "@stodex-ai/ui/v2/icon-button-v2"
import { TooltipV2 } from "@stodex-ai/ui/v2/tooltip-v2"
import { TextShimmer } from "@stodex-ai/ui/text-shimmer"
import { Markdown } from "@stodex-ai/session-ui/markdown"
import { formatJsonOutput } from "@stodex-ai/session-ui/json-output"
import { showToast } from "@/utils/toast"
import { DiffChanges } from "@stodex-ai/ui/diff-changes"
import { WebSessionCardIcon } from "@/components/web-session-card-icon"
import { WebSubagentIcon } from "@/components/web-subagent-icon"
import { WebAgentActivityLine } from "@/components/web-agent-activity-line"
import { webActivityKind, webAgentActivity, webComputerProcess, webComputerStep, webToolOperation } from "@/utils/web-activity"
import { webToolFiles, webToolFileKey, webToolAttachments, webToolAttachmentOutput, webReadImages } from "./web-tool-files"
import { WebMediaPreview } from "@/components/web-media-preview"
import { webSearchResults } from "./web-search-results"
import { Timeline } from "./rows"
import { createDisclosureReveal } from "./disclosure-scroll"
import { workbenchText } from "@/components/workbench/copy"
export { webToolFiles } from "./web-tool-files"

const canvasTools: Record<string, Parameters<typeof workbenchText>[1]> = {
  canvas_workflow_list: "canvasToolList",
  canvas_workflow_get: "canvasToolRead",
  canvas_workflow_create: "canvasToolCreate",
  canvas_workflow_update: "canvasToolUpdate",
  canvas_workflow_validate: "canvasToolValidate",
  canvas_workflow_publish: "canvasToolPublish",
  canvas_workflow_runs: "canvasToolHistory",
  canvas_workflow_save_result: "canvasToolDeliver",
  workspace_read: "workspaceToolRead",
  workspace_write: "workspaceToolWrite",
  canvas_workflow_run: "canvasToolRun",
  canvas_workflow_status: "canvasToolStatus",
  canvas_workflow_result: "canvasToolResult",
  canvas_workflow_stop: "canvasToolStop",
}

export function WebImageActivity(props: {
  images: { url: string; name: string }[]
  sent?: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const language = useLanguage()
  const dialog = useDialog()
  const id = createUniqueId()
  const reveal = createDisclosureReveal()
  return (
    <section class="assistant-process web-image-activity" data-component="web-image-activity">
      <button
        type="button"
        class="assistant-process-header"
        aria-expanded={props.open}
        aria-controls={id}
        onClick={(event) => {
          props.onOpenChange(!props.open)
          reveal(event.currentTarget)
        }}
      >
        <WebSessionCardIcon kind="images" />
        <span class="assistant-process-title">
          {language.t(
            props.sent
              ? props.images.length === 1
                ? "web.activity.imageSent"
                : "web.activity.imagesSent"
              : props.images.length === 1
                ? "web.activity.imageViewed"
                : "web.activity.imagesViewed",
            {
              count: props.images.length,
            },
          )}
        </span>
        <DisclosureChevron />
      </button>
      <DisclosurePanel id={id} open={props.open}>
        <div class="web-image-activity-thumbnails">
          <For each={props.images}>
            {(image, index) => (
              <button
                type="button"
                title={image.name}
                onClick={() => {
                  const images = props.images.map(item => ({ src: item.url, alt: item.name }))
                  dialog.push(() => <ImagePreview images={images} initialIndex={index()} />)
                }}
              >
                <img src={image.url} alt={image.name} loading="lazy" decoding="async" />
              </button>
            )}
          </For>
        </div>
      </DisclosurePanel>
    </section>
  )
}

// Compact activity summaries keep tool detail separate from visible narration.
export function WebProcessGroup(props: {
  onOpenAgent?: (id: string) => void
  directory: string
  groups: PartGroup[]
  images?: boolean
  part: (messageID: string, partID: string) => Part | undefined
  render: (group: Accessor<PartGroup>) => JSX.Element
  busy: boolean
  open?: boolean
  onOpenChange: (value: boolean | undefined) => void
}) {
  const language = useLanguage()
  const id = createUniqueId()
  const [state, setState] = createStore({ elapsed: 0, baseline: 0, mounted: false })
  let header: HTMLButtonElement | undefined
  let content: HTMLDivElement | undefined
  const groups = createMemo(() => new Map(props.groups.map(group => [group.key, group])))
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
  const computer = createMemo(() => webComputerProcess(tools()))
  const agents = createMemo(() => tools().flatMap((part) => webAgentActivity(part) ?? []))
  const kinds = createMemo(() => [...new Set(tools().map((part) => webActivityKind(part.tool)))])
  const activeTool = createMemo(() =>
    props.busy
      ? tools().findLast((part) => part.state.status === "running" || part.state.status === "pending")
      : undefined,
  )
  const activeLabel = createMemo(() => {
    const tool = activeTool()
    if (computer() || (tool && webComputerStep(tool))) return language.t("web.activity.computer")
    if (tool) {
      const description = tool.state.input.description
      return typeof description === "string" && description.trim() ? description.trim() : toolSummary(tool, language)
    }
    const reasoning = parts().findLast(part => part.type === "reasoning")
    return (reasoning?.type === "reasoning" && Timeline.reasoningHeading(reasoning.text)) || language.t("web.thinking.active")
  })
  const summary = createMemo(() => {
    if (computer()) return language.t("web.activity.computer")
    if (agents().length)
      return ["started", "completed"]
        .flatMap((status) => {
          const names = agents()
            .filter((agent) => agent.status === status)
            .map((agent) => agent.name)
          return names.length
            ? language.t(status === "started" ? "web.activity.agentsStarted" : "web.activity.agentsCompleted", {
                names: names.join(language.t("web.activity.separator")),
              })
            : []
        })
        .join(language.t("web.activity.separator"))
    const categories = new Map<string, number>()
    const operationLabels = new Map<string, string>()
    const edited = new Set<string>()
    tools().forEach((part) => {
      const operation = webToolOperation(part.tool, part.state.input)
      if (operation) operationLabels.set(operation, language.t(operation))
      const category = operation ?? (webComputerStep(part) ? "computer" :
        part.tool === "bash"
          ? "commands"
          : ["read", "glob", "grep", "list"].includes(part.tool)
            ? "files"
            : ["write", "edit", "apply_patch"].includes(part.tool)
              ? "edits"
              : webActivityKind(part.tool) === "preview"
                ? "browser"
                : part.tool)
      if (category === "edits") {
        webToolFiles(part).forEach((file) => edited.add(webToolFileKey(file.file, props.directory)))
        categories.set(category, edited.size)
        return
      }
      categories.set(category, (categories.get(category) ?? 0) + 1)
    })
    return [...categories]
      .map(([category, count]) => {
        const operation = operationLabels.get(category)
        if (operation) return operation + (count > 1 ? ` ×${count}` : "")
        if (category === "commands")
          return language.t(count === 1 ? "web.activity.commandSingle" : "web.activity.commands", { count })
        if (category === "files")
          return language.t(count === 1 ? "web.activity.fileSingle" : "web.activity.files", { count })
        if (category === "edits")
          return language.t(count === 1 ? "web.activity.editSingle" : "web.activity.edits", { count })
        if (category === "browser") return language.t("web.activity.browser")
        if (category === "computer") return language.t("web.activity.computer")
        if (/^task[_-]?output$/i.test(category))
          return language.t("web.activity.taskOutput") + (count > 1 ? ` ×${count}` : "")
        return language.t("web.activity.tool.done", {
          tool: Object.hasOwn(canvasTools, category) ? workbenchText(language.locale(), canvasTools[category]) : getToolInfo(category).title,
          detail: count > 1 ? ` ×${count}` : "",
        })
      })
      .join(language.t("web.activity.separator"))
  })
  // A tool may fail and be retried successfully. Its error belongs to that step;
  // this header reports whether the process is still running.
  const open = () => props.open ?? false
  const reveal = createDisclosureReveal()
  const seconds = () => (props.busy ? Math.max(duration(), state.baseline + state.elapsed) : duration())
  createEffect(() => {
    if (open()) {
      setState("mounted", true)
      return
    }
    if (content?.contains(document.activeElement)) header?.focus({ preventScroll: true })
    if (!state.mounted) return
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return setState("mounted", false)
    const timer = setTimeout(() => setState("mounted", false), 240)
    onCleanup(() => clearTimeout(timer))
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
    <Switch>
      <Match when={props.onOpenAgent && agents().length > 0 && agents().length === tools().length}>
        <For each={["started", "completed"] as const}>{status => {
          const group = () => agents().filter(agent => agent.status === status)
          const label = () => language.t(status === "started" ? "web.activity.agentsStarted" : "web.activity.agentsCompleted", { names: "\uFFFC" }).split("\uFFFC")
          return <Show when={group().length}><WebAgentActivityLine agents={group()} prefix={label()[0]} suffix={label()[1] ?? ""} onOpen={props.onOpenAgent!} /></Show>
        }}</For>
      </Match>
      <Match when={props.images}>
        <WebImageActivity images={parts().flatMap(webReadImages)} open={!!props.open} onOpenChange={props.onOpenChange} />
      </Match>
      <Match when={tools().length === 1 && parts().length === 1 &&
        (tools()[0].tool === "canvas_workflow_run" || webToolFiles(tools()[0]).length === 1)}>
        <For each={[...groups().keys()]}>{key => {
          const group = createMemo<PartGroup>(previous => groups().get(key) ?? previous, groups().get(key)!)
          return untrack(() => props.render(group))
        }}</For>
      </Match>
      <Match when={true}>
        <section class="assistant-process" data-active={props.busy}>
          <button
            ref={header}
            type="button"
            class="assistant-process-header"
            aria-expanded={open()}
            aria-controls={id}
            onClick={(event) => {
              props.onOpenChange(!open())
              reveal(event.currentTarget)
            }}
          >
            <Show
              when={agents().length}
              fallback={
                  <Show when={!props.busy ? tools()[0] : undefined}>
                  {(tool) => (
                    <WebSessionCardIcon
                      kind={
                        computer() ? "computer" : kinds().length === 1 ? kinds()[0] : "activity"
                      }
                    />
                  )}
                </Show>
              }
            >
              <span class="web-activity-agents">
                <For each={agents()}>{(agent) => <WebSubagentIcon seed={agent.name} />}</For>
              </span>
            </Show>
            <span class="assistant-process-title">
              <Show when={props.busy && !agents().length} fallback={summary() || language.t("web.thinking.done")}>
                <TextShimmer
                  text={activeLabel()}
                />
              </Show>
            </span>
            <Show when={!props.busy && !tools().length && seconds() > 0}>
              <span class="assistant-process-meta">· {language.t("web.thinking.seconds", { count: seconds() })}</span>
            </Show>
            <DisclosureChevron />
          </button>
          <div class="assistant-process-steps-outer" classList={{ expanded: open() }}
            onTransitionEnd={event => {
              if (event.target === event.currentTarget && event.propertyName === "grid-template-rows" && !open() &&
                event.currentTarget.getBoundingClientRect().height < 0.5)
                setState("mounted", false)
            }}>
            <Show when={state.mounted}>
              <div ref={content} id={id} class="assistant-process-steps" data-scrollable tabIndex={0} aria-hidden={!open()} inert={!open()}>
                <For each={[...groups().keys()]}>
                  {(key) => {
                    // Streaming rebuilds group objects. Keep mounted rows keyed by identity
                    // so appending a thought cannot clear the inner scroll container.
                    const group = createMemo<PartGroup>(previous => groups().get(key) ?? previous, groups().get(key)!)
                    return <div class="assistant-process-step">{untrack(() => props.render(group))}</div>
                  }}
                </For>
              </div>
            </Show>
          </div>
        </section>
      </Match>
    </Switch>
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
  const reveal = createDisclosureReveal()
  const text = createMemo(() => props.text.replace(/[`*_#>]+/g, "").replace(/\s+/g, " ").trim())
  return (
    <div class="assistant-process-thinking">
      <button
        type="button"
        class="assistant-process-step-label"
        aria-label={`${language.t(props.note ? "web.thinking.note" : "web.thinking.label")} ${text()}`}
        aria-expanded={props.open}
        aria-controls={id}
        onClick={(event) => {
          props.onOpenChange(!props.open)
          reveal(event.currentTarget)
        }}
      >
        <WebSessionCardIcon kind="thinking" />
        <span class="assistant-process-step-preview">{text()}</span>
        <DisclosureChevron />
      </button>
      <DisclosurePanel id={id} open={props.open}>
        <div class="assistant-process-message">
          {props.children}
        </div>
      </DisclosurePanel>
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
  const dialog = useDialog()
  const id = createUniqueId()
  const reveal = createDisclosureReveal()
  const parts = createMemo(() => new Map(props.parts.map(part => [part.id, part])))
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
          onClick={(event) => {
            props.onOpenChange(!props.open)
            reveal(event.currentTarget)
          }}
        >
          <WebSessionCardIcon kind="read" />
          <span>{groups()}</span>
          <DisclosureChevron />
        </button>
      </Show>
      <DisclosurePanel id={id} open={!!props.inline || props.open}>
        <div class="web-context-steps">
          <For each={[...parts().keys()]}>
            {(partID) => {
              const part = createMemo<ToolPart>(previous => parts().get(partID) ?? previous, parts().get(partID)!)
              const outputID = createUniqueId()
              const output = () => {
                const value = part().state
                if (value.status === "error") return value.error
                if (value.status !== "completed") return ""
                if (part().tool !== "read") return value.output
                return (
                  value.output
                    .match(
                      /^<path>[^\n]*<\/path>\r?\n<type>file<\/type>\r?\n<content>\r?\n([\s\S]*?)\r?\n<\/content>/,
                    )?.[1]
                    .trim() ?? value.output
                )
              }
              const title = () => toolSummary(part(), language)
              const image = () => webReadImages(part())[0]?.url
              const metadata = () => {
                const state = part().state
                return state.status === "completed" ? state.metadata : undefined
              }
              return (
                <div class="web-tool-step" data-timeline-part-id={partID}>
                  <button
                    type="button"
                    class="web-tool-row"
                    aria-expanded={props.partOpen(part())}
                    aria-controls={outputID}
                    onClick={(event) => {
                      props.onPartOpenChange(part(), !props.partOpen(part()))
                      reveal(event.currentTarget)
                    }}
                    title={title()}
                  >
                    <WebActivityIcon tool={part().tool} />
                    <span>{title()}</span>
                    <DisclosureChevron />
                  </button>
                  <DisclosurePanel id={outputID} open={props.partOpen(part())}>
                    <div class="web-tool-output">
                      <Show when={image()}>
                        <WebToolActions output={output()} />
                      </Show>
                      <Show
                        when={image()}
                        fallback={
                          <WebTextOutput
                            title={
                              part().tool === "read"
                                ? String(part().state.input.filePath ?? part().state.input.path ?? "")
                                    .split(/[\\/]/)
                                    .pop()
                                : undefined
                            }
                            output={
                              part().state.status === "completed"
                                ? output() || language.t("web.tool.noOutput")
                                : output() || JSON.stringify(part().state.input, null, 2)
                            }
                          />
                        }
                      >
                        {(src) => (
                          <button
                            type="button"
                            class="web-tool-image"
                            aria-label={title()}
                            onClick={() => dialog.push(() => <ImagePreview src={src()} alt={title()} />)}
                          >
                            <img src={src()} alt={title()} />
                          </button>
                        )}
                      </Show>
                      <Show when={
                        metadata()?.type === "text-page" &&
                        (Number(metadata()?.offset) > 1 ||
                          metadata()?.truncated === true ||
                          typeof metadata()?.next === "number")
                      }>
                        <div class="web-read-pagination" data-component="tool-output-metadata">
                          <Show
                            when={typeof metadata()?.offset === "number"}
                          >
                            <span>
                              {language.t("web.tool.readOffset", {
                                offset: Number(metadata()?.offset),
                              })}
                            </span>
                          </Show>
                          <Show when={metadata()?.truncated === true}>
                            <span>{language.t("web.tool.readTruncated")}</span>
                          </Show>
                          <Show
                            when={typeof metadata()?.next === "number"}
                          >
                            <span>
                              {language.t("web.tool.readNext", {
                                offset: Number(metadata()?.next),
                              })}
                            </span>
                          </Show>
                        </div>
                      </Show>
                    </div>
                  </DisclosurePanel>
                </div>
              )
            }}
          </For>
        </div>
      </DisclosurePanel>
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
  const dialog = useDialog()
  const fileLink = useFileLink()
  const id = createUniqueId()
  const reveal = createDisclosureReveal()
  const [state, setState] = createStore({ files: {} as Record<string, boolean> })
  const files = createMemo(() => webToolFiles(props.part))
  const attachments = createMemo(() => webToolAttachments(props.part))
  const attachmentOutput = createMemo(() => webToolAttachmentOutput(props.part, attachments().filter(file => fileLink?.matches(file.url))))
  const searchResults = createMemo(() => webSearchResults(props.part))
  const title = () => toolSummary(props.part, language)
  const rawOutput = createMemo(() => {
    const state = props.part.state
    // Task errors retain the child-session link; dismissed questions retain their own notice.
    if (state.status === "error" && !["task", "question"].includes(props.part.tool)) return state.error
    if (state.status === "completed" && !state.output && attachments().length) return undefined
    if (state.status === "completed" && !state.output && !["bash", "task"].includes(props.part.tool))
      return language.t("web.tool.noOutput")
    if (!ToolRegistry.render(props.part.tool)) {
      if (state.status === "completed") return state.output || language.t("web.tool.noOutput")
      if (state.status === "error") return state.error
    }
    // These legacy renderers omit the fetched body or reduce search results to URLs.
    if (["webfetch", "websearch"].includes(props.part.tool) && state.status === "completed")
      return state.output || language.t("web.tool.noOutput")
    if (
      (state.status === "pending" || state.status === "running") &&
      !["bash", "task", "skill", "write", "edit", "apply_patch"].includes(props.part.tool)
    )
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
              type="button"
              class="web-tool-row"
              aria-expanded={props.open}
              aria-controls={id}
              title={title()}
              onClick={(event) => {
                props.onOpenChange(!props.open)
                reveal(event.currentTarget)
              }}
            >
              <Show when={webAgentActivity(props.part)} fallback={<WebActivityIcon tool={props.part.tool} />}>
                {(agent) => <WebSubagentIcon seed={agent().name} />}
              </Show>
              <span>{title()}</span>
              <DisclosureChevron />
            </button>
          </div>
          <DisclosurePanel id={id} open={props.open}>
            <div
              class="web-tool-detail"
              classList={{
                "web-shell-detail": props.part.tool === "bash" && props.part.state.status !== "error",
                "web-skill-detail":
                  props.part.tool === "skill" && props.part.state.status === "completed" && !!props.part.state.output,
              }}
            >
              <Show when={props.part.tool === "bash" && props.part.state.status !== "error"}>
                <div class="web-shell-title">Shell</div>
              </Show>
              <Show when={props.part.tool !== "bash" && props.part.state.status !== "error" && !rawOutput() &&
                !(props.part.tool === "task" && props.part.state.status === "completed" && props.part.state.output)}>
                <WebToolActions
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
                    <Show
                      when={
                        props.part.tool === "webfetch" &&
                        typeof props.part.state.input.url === "string" &&
                        /^https?:\/\//i.test(props.part.state.input.url)
                      }
                    >
                      <a
                        class="web-tool-source-link"
                        href={String(props.part.state.input.url)}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {String(props.part.state.input.url)}
                      </a>
                    </Show>
                    <Show
                      when={props.part.tool === "websearch" && props.part.state.status === "completed"}
                      fallback={
                        <WebTextOutput
                          compact={props.part.tool === "webfetch" && props.part.state.status === "completed"}
                          output={attachmentOutput() ?? output()}
                          copyOutput={output()}
                        />
                      }
                    >
                      <div class="web-output-box">
                        <div class="web-output-title">
                          <span>{getToolInfo("websearch").title}</span>
                          <WebToolActions output={output()} />
                        </div>
                        <div class="web-search-result" data-scrollable tabIndex={0}>
                          <Show when={searchResults()} fallback={<Markdown text={output()} />}>
                            {(results) => (
                              <Show when={results().length} fallback={<p>{language.t("web.tool.noOutput")}</p>}>
                                <ul>
                                  <For each={results()}>
                                    {(result) => (
                                      <li>
                                        <a href={result.url} target="_blank" rel="noopener noreferrer">
                                          {result.title}
                                        </a>
                                      </li>
                                    )}
                                  </For>
                                </ul>
                              </Show>
                            )}
                          </Show>
                        </div>
                      </div>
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
              <Show when={attachments().length}>
                <div class="web-tool-output">
                  <For each={attachments()}>
                    {(file) => (
                      <Show
                        when={file.image}
                        fallback={
                          <Show when={"media" in file && file.media} fallback={
                            file.url.startsWith("data:") && fileLink?.matches(file.url)
                              ? fileLink.render({ href: file.url, title: file.name, mime: file.mime })
                              : <a href={file.url} target="_blank" rel="noopener noreferrer">{file.name}</a>
                          }>
                            {kind => <figure class="web-tool-media" data-media={kind()}>
                              <WebMediaPreview source={file.url} kind={kind()} label={file.name}
                                fallback={() => <p role="status">{language.t("web.fileCard.unavailable")}</p>} />
                              <figcaption><a href={file.url} target="_blank" rel="noopener noreferrer" title={file.name}>{file.name}</a></figcaption>
                            </figure>}
                          </Show>
                        }
                      >
                        <button
                          type="button"
                          class="web-tool-image"
                          aria-label={file.name}
                          onClick={() => {
                            const files = attachments().filter(item => item.image)
                            const images = files.map(item => ({ src: item.url, alt: item.name }))
                            dialog.push(() => <ImagePreview images={images} initialIndex={files.indexOf(file)} />)
                          }}
                        >
                          <img src={file.url} alt={file.name} />
                        </button>
                      </Show>
                    )}
                  </For>
                </div>
              </Show>
              <Show
                when={props.part.tool === "task" && props.part.state.status === "completed" && props.part.state.output}
              >
                {(output) => (
                  <div class="web-tool-output" data-component="tool-output">
                    <WebTextOutput output={output()} />
                  </div>
                )}
              </Show>
            </div>
          </DisclosurePanel>
        </div>
      }
    >
      <div data-component="web-edit-files" data-tool-part-id={props.part.id}>
        <For each={files()}>
          {(file) => (
            <WebEditFile
              file={file}
              created={
                props.part.tool === "write" &&
                props.part.state.status === "completed" &&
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
  const id = createUniqueId()
  const reveal = createDisclosureReveal()
  return (
    <div data-component="web-tool-step" data-edit="true" data-edit-file={props.file.file}>
      <div class="web-tool-heading" data-files="true">
        <button
          type="button"
          class="web-tool-row"
          aria-expanded={props.open}
          aria-controls={id}
          title={props.file.file}
          onClick={(event) => {
            props.onOpenChange(!props.open)
            reveal(event.currentTarget)
          }}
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
      <DisclosurePanel id={id} open={props.open}>
        <WebEditDiff file={props.file} onContentRendered={props.onContentRendered} />
      </DisclosurePanel>
    </div>
  )
}

export function WebEditDiff(props: { file: ReturnType<typeof webToolFiles>[number]; onContentRendered?: () => void }) {
  const component = useFileComponent()
  const diff = createMemo(() => resolveFileDiff(props.file))
  const changes = createMemo(() =>
    props.file.counted
      ? props.file
      : diff()?.hunks.reduce(
          (total, hunk) => ({
            additions: total.additions + hunk.additionCount,
            deletions: total.deletions + hunk.deletionCount,
          }),
          { additions: 0, deletions: 0 },
        ),
  )
  return (
    <div class="web-tool-detail web-edit-detail">
      <div class="web-edit-file-title">
        <span title={props.file.file}>{props.file.file}</span>
        <Show when={changes()}>{(changes) => <DiffChanges changes={changes()} />}</Show>
        <WebToolActions output={props.file.patch ?? props.file.after ?? ""} />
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
  )
}

function WebActivityIcon(props: { tool: string }) {
  return <WebSessionCardIcon kind={webActivityKind(props.tool)} />
}

function toolSummary(part: ToolPart, language: ReturnType<typeof useLanguage>, files = false) {
  const state = part.state
  const step = webComputerStep(part)
  if (step) {
    const title = language.t(step)
    return state.status === "error" ? language.t("web.activity.tool.failed", { tool: title, detail: "" }) : title
  }
  const input = state.input
  const info = getToolInfo(part.tool, input)
  const description = [input.description, input.title].find(
    (value): value is string => typeof value === "string" && !!value.trim(),
  )
  const path = [input.filePath, input.path, info.subtitle].find(
    (value): value is string => typeof value === "string" && !!value,
  )
  const status = state.status === "completed" ? "done" : state.status === "error" ? "failed" : "running"
  const operation = webToolOperation(part.tool, input)
  if (operation) {
    const label = language.t(operation)
    const file = [input.output_file, input.output_path, input.path, input.input_file].find(
      (value): value is string => typeof value === "string" && !!value.trim(),
    )
    const detail = [part.tool === "call_model" && input.model, file?.split(/[\\/]/).at(-1)]
      .filter(value => typeof value === "string" && value).join(" · ")
    const title = status === "done" ? label : language.t(`web.activity.operation.${status}`, { operation: label })
    return detail ? `${title} · ${detail}` : title
  }
  const canvasAction = Object.hasOwn(canvasTools, part.tool) ? canvasTools[part.tool] : undefined
  if (canvasAction) return language.t(`web.activity.tool.${status}`, { tool: workbenchText(language.locale(), canvasAction), detail: "" })
  const agent = webAgentActivity(part)
  if (agent)
    return language.t(agent.status === "started" ? "web.activity.agentsStarted" : "web.activity.agentsCompleted", {
      names: agent.name,
    })
  if (/^task[_-]?output$/i.test(part.tool)) return language.t("web.activity.taskOutput")
  if (part.tool === "bash") {
    const detail = typeof input.command === "string" && input.command.trim() ? input.command : description || info.title
    if (state.status === "completed") {
      if (typeof state.metadata.task_id === "string")
        return language.t("web.activity.commandBackground", { detail })
      if (state.metadata.timeout === true) return language.t("web.activity.commandTimedOut", { detail })
      const code = state.metadata.exit ?? state.metadata.exitCode
      // Some commands use non-zero exit codes for legitimate outcomes (e.g. rg and robocopy).
      if (typeof code === "number" && code !== 0) return language.t("web.tool.exitCode", { code }) + " · " + detail
      const seconds = Math.max(0, Math.round((state.time.end - state.time.start) / 1000))
      return language.t(seconds ? "web.activity.commandDone" : "web.activity.commandRan", { seconds, detail })
    }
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

function WebTextOutput(props: { output: string; copyOutput?: string; title?: string; compact?: boolean }) {
  const language = useLanguage()
  const json = createMemo(() => formatJsonOutput(props.output))
  const preview = createMemo(() =>
    props.compact
      ? props.output
          .split(/\r\n|\r|\n/)
          .filter((line) => line.trim())
          .join("\n")
      : props.output,
  )
  return (
    <div class="web-output-box">
      <div class="web-output-title">
        <span>{props.title || (json() ? "JSON" : language.t("web.tool.plainText"))}</span>
        <WebToolActions output={props.copyOutput ?? props.output} />
      </div>
      <Show when={json()} fallback={<pre data-scrollable tabIndex={0}>{preview()}</pre>}>
        {value => <div class="web-output-json"><Markdown text={value().markdown} /></div>}
      </Show>
    </div>
  )
}

function WebToolActions(props: { output: string }) {
  const language = useLanguage()
  const i18n = useI18n()
  const [state, setState] = createStore({ copied: false })
  let timer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(timer))
  const label = () => (state.copied ? i18n.t("ui.message.copied") : language.t("web.tool.copyResult"))
  return (
    <div class="web-tool-actions">
      <TooltipV2 value={label()} placement="top">
        <IconButtonV2
          variant="ghost-muted"
          icon={<Icon name={state.copied ? "check" : "copy"} size="small" />}
          aria-label={label()}
          disabled={!props.output}
          onClick={() =>
            void navigator.clipboard
              .writeText(props.output)
              .then(() => {
                clearTimeout(timer)
                setState("copied", true)
                timer = setTimeout(() => setState("copied", false), 2000)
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
    </div>
  )
}
