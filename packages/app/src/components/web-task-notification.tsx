import { DisclosurePanel } from "@/components/disclosure-panel"
import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { createMemo, createUniqueId, lazy, onCleanup, Show, Suspense } from "solid-js"
import { createStore } from "solid-js/store"
import { Icon } from "@stodex-ai/ui/icon"
import { IconButtonV2 } from "@stodex-ai/ui/v2/icon-button-v2"
import { useI18n } from "@stodex-ai/ui/context/i18n"
import { showToast } from "@/utils/toast"
import type { webTaskNotification } from "@/utils/web-task-notification"
import { extractTag } from "@stodex-ai/schema/task-notification-display"
import { useLanguage } from "@/context/language"
import { Markdown } from "@stodex-ai/session-ui/markdown"
import { formatJsonOutput } from "@stodex-ai/session-ui/json-output"
import { formatWorkflowNotification } from "@stodex-ai/schema/workflow-notification-format"
import { webAgentNotice } from "@/utils/web-activity"
import { WebSubagentIcon } from "./web-subagent-icon"
import { WebAgentActivityLine } from "./web-agent-activity-line"
import { useSDK } from "@/context/sdk"
import type { mediaResults } from "./workbench/workflow-media"

const WorkflowMediaGallery = lazy(() => import("./workbench/workflow-media-gallery").then(module => ({ default: module.WorkflowMediaGallery })))

function DeliveryMedia(props: { directory?: string; result: ReturnType<typeof mediaResults> }) {
  const sdk = useSDK()
  return <Suspense><WorkflowMediaGallery directory={props.directory ?? sdk().directory} result={props.result} /></Suspense>
}

const notificationGlyphs = {
  completed: "circle-check", failed: "circle-x", stopped: "circle-stop", killed: "circle-stop",
  cancelled: "circle-stop", paused: "circle-pause", running: "clock", pending: "clock",
} as const

export function WebTaskNotification(props: {
  notification: NonNullable<ReturnType<typeof webTaskNotification>>
  onOpenAgent?: (id: string) => void
}) {
  const i18n = useI18n()
  const language = useLanguage()
  const [state, setState] = createStore({ copied: false, expanded: false })
  const detailID = createUniqueId()
  const agent = () => webAgentNotice(props.notification)
  const canvas = () => props.notification.canvas
  const shell = createMemo(() => {
    const notice = props.notification
    if (!extractTag(notice.text, "task-id")?.startsWith("job_") && extractTag(notice.text, "task-type") !== "local_shell") return
    const match = /^Background task "(.+)" (failed|completed)(?: \(exit code (-?\d+)\))?$/.exec(notice.summary)
    if (match?.[2] === notice.status) return { title: match[1], code: match[3] }
  })
  const summary = () => {
    const title = canvas()?.title
    if (title) return title
    const sender = props.notification.agentMessage
    if (sender) return [sender.name, sender.summary?.trim()].filter(Boolean).join(" · ")
    return agent() ? `${agent()!.name} ${status().text}` : shell()?.title ?? props.notification.summary.split("\n")[0]
  }
  const detail = createMemo(() => {
    if (props.notification.agentMessage) return props.notification.agentMessage.message
    const result =
      extractTag(props.notification.text, "result") ?? extractTag(props.notification.text, "teammate-message")
    if (!result) return props.notification.summary
    // Only Workflow envelopes are transport metadata. Ordinary agent results
    // may legitimately contain XML examples and must retain their surrounding text.
    const workflow = extractTag(props.notification.text, "task-type") === "local_workflow"
    const wrapped = workflow && /^\s*<coordinator-event(?:\s[^>]*)?>[\s\S]*<\/coordinator-event>\s*$/.test(result)
    const content = workflow
      ? (wrapped ? extractTag(result, "coordinator-event")! : result)
          .replace(/<!--planning-session:[\s\S]*?-->/g, "")
          .trim()
      : result
    return content || props.notification.summary
  })
  const formatted = createMemo(() =>
    !props.notification.agentMessage && extractTag(props.notification.text, "task-type") === "local_workflow"
      ? formatWorkflowNotification(detail())
      : detail(),
  )
  // Retain the rendered form during the disclosure's closing animation.
  const json = createMemo<ReturnType<typeof formatJsonOutput>>(previous =>
    state.expanded ? formatJsonOutput(detail()) : previous,
  )
  // Test JSON before Markdown: strings inside a JSON result may contain Markdown
  // syntax that must remain literal. Closed notices do not format or mount code.
  const markdown = () => json()?.markdown ?? (
    /(^|\n)(?:#{1,6}\s|```|~~~|\s*\|.*\||[-*]\s|\d+\.\s)|\*\*[^*\n]+\*\*/.test(formatted())
      ? formatted()
      : undefined
  )
  const status = () => {
    if (props.notification.status === "completed")
      return { icon: "check", text: language.t("web.workflow.status.completed") } as const
    if (props.notification.status === "failed")
      return { icon: "circle-x", text: language.t("web.workflow.status.failed") } as const
    if (["killed", "cancelled", "stopped"].includes(props.notification.status))
      return { icon: "stop", text: language.t("web.workflow.status.stopped") } as const
    if (props.notification.status === "running")
      return { icon: "status", text: language.t("web.workflow.status.running") } as const
    if (props.notification.status === "pending")
      return { icon: "status", text: language.t("web.workflow.status.pending") } as const
    if (props.notification.status === "paused")
      return { icon: "status", text: language.t("web.workflow.status.paused") } as const
    if (props.notification.status === "permission" || props.notification.status === "waiting_permission")
      return { icon: "shield", text: language.t("web.workflow.status.permission") } as const
    if (props.notification.status === "blocked")
      return { icon: "warning", text: language.t("web.notification.status.blocked") } as const
    if (props.notification.status === "advisory")
      return { icon: "comment", text: language.t("web.notification.status.advisory") } as const
    if (props.notification.status === "warning")
      return { icon: "warning", text: language.t("web.notification.status.warning") } as const
    return { icon: "help", text: language.t("common.unknown") } as const
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(timer))
  const label = () => i18n.t(state.copied ? "ui.message.copied" : "ui.message.copy")
  return (
    <div
      data-component="web-task-notification"
      data-status={props.notification.status}
      data-agent={!!agent()}
      data-workflow={extractTag(props.notification.text, "task-type") === "local_workflow" ? "" : undefined}
      data-shell={shell() ? "" : undefined}
      data-timeline-part-id={props.notification.partID}
    >
      <Show
        when={props.onOpenAgent && agent()}
        fallback={
          <>
            <div data-slot="notification-heading">
              <span data-slot="notification-status" aria-hidden="true">
                <Show when={agent()} fallback={
                  <InterfaceIcon name={notificationGlyphs[props.notification.status as keyof typeof notificationGlyphs] ?? "circle-alert"} size={14} data-notification-status-icon />
                }>
                  {(agent) => <WebSubagentIcon seed={agent().name} />}
                </Show>
              </span>
              <button
                type="button"
                data-action="notification-toggle"
                aria-expanded={state.expanded}
                aria-controls={detailID}
                onClick={() => setState("expanded", (value) => !value)}
              >
                <span data-slot="notification-summary" title={summary()}>
                  {summary()}
                </span>
                <Icon name={state.expanded ? "chevron-down" : "chevron-right"} size="small" aria-hidden="true" />
              </button>
              <Show when={!agent()}>
                <span data-slot="notification-state">
                  {status().text}
                  <Show when={shell()?.code}>{code => " · " + language.t("web.tool.exitCode", { code: code() })}</Show>
                </span>
              </Show>
              <IconButtonV2
                variant="ghost-muted"
                icon={<Icon name={state.copied ? "check" : "copy"} size="small" />}
                aria-label={label()}
                onClick={() => {
                  void navigator.clipboard
                    .writeText(props.notification.text)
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
                }}
              />
            </div>
            <Show when={canvas()?.result.files.size ? canvas() : undefined}>{delivery =>
              <DeliveryMedia directory={delivery().directory} result={delivery().result} />
            }</Show>
            <DisclosurePanel id={detailID} open={state.expanded}>
              <div data-slot="notification-detail">
                <Show when={markdown()} fallback={<pre data-scrollable tabIndex={0}>{detail()}</pre>}>
                  {content => <div data-scrollable data-slot="notification-markdown" data-format={json() ? "json" : undefined}>
                    <Markdown text={content()} />
                  </div>}
                </Show>
              </div>
            </DisclosurePanel>
          </>
        }
      >
        {(sender) => (
          <WebAgentActivityLine
            agents={[sender()]}
            suffix={
              props.notification.agentMessage
                ? props.notification.agentMessage.summary
                  ? " · " + props.notification.agentMessage.summary
                  : ""
                : " " + status().text
            }
            onOpen={props.onOpenAgent!}
          />
        )}
      </Show>
    </div>
  )
}
