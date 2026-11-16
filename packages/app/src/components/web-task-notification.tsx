import { createMemo, createUniqueId, Match, onCleanup, Show, Switch } from "solid-js"
import { createStore } from "solid-js/store"
import { Icon } from "@stodex-ai/ui/icon"
import { IconButtonV2 } from "@stodex-ai/ui/v2/icon-button-v2"
import { useI18n } from "@stodex-ai/ui/context/i18n"
import { showToast } from "@/utils/toast"
import type { webTaskNotification } from "@/utils/web-task-notification"
import { extractTag } from "@stodex-ai/schema/task-notification-display"
import { useLanguage } from "@/context/language"
import { Markdown } from "@stodex-ai/session-ui/markdown"
import { formatWorkflowNotification } from "@stodex-ai/schema/workflow-notification-format"
import { webAgentNotice } from "@/utils/web-activity"
import { WebSubagentIcon } from "./web-subagent-icon"
import { WebAgentActivityLine } from "./web-agent-activity-line"

export function WebTaskNotification(props: {
  notification: NonNullable<ReturnType<typeof webTaskNotification>>
  onOpenAgent?: (id: string) => void
}) {
  const i18n = useI18n()
  const language = useLanguage()
  const [state, setState] = createStore({ copied: false, expanded: false })
  const detailID = createUniqueId()
  const agent = () => webAgentNotice(props.notification)
  const shell = createMemo(() => {
    const notice = props.notification
    if (!extractTag(notice.text, "task-id")?.startsWith("job_") && extractTag(notice.text, "task-type") !== "local_shell") return
    const match = /^Background task "(.+)" (failed|completed)(?: \(exit code (-?\d+)\))?$/.exec(notice.summary)
    if (match?.[2] === notice.status) return { title: match[1], code: match[3] }
  })
  const summary = () => {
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
  // Plain logs/XML remain literal. Structured reports use the shared sanitized
  // Markdown renderer, mounted only while their disclosure is open.
  const markdown = () => /(^|\n)(?:#{1,6}\s|```|~~~|\s*\|.*\||[-*]\s|\d+\.\s)|\*\*[^*\n]+\*\*/.test(formatted())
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
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                    stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round" data-notification-status-icon>
                    <circle cx="8" cy="8" r="6" />
                    <Switch fallback={<path d="M8 4.5v4M8 11h.01" />}>
                      <Match when={props.notification.status === "completed"}><path d="m4.5 8 2.3 2.3 4.7-4.7" /></Match>
                      <Match when={props.notification.status === "failed"}><path d="m5.8 5.8 4.4 4.4m0-4.4-4.4 4.4" /></Match>
                      <Match when={["killed", "cancelled", "stopped", "paused"].includes(props.notification.status)}>
                        <rect x="5.5" y="5.5" width="5" height="5" rx=".4" />
                      </Match>
                      <Match when={["running", "pending"].includes(props.notification.status)}><path d="M8 4.5V8l2.5 1.5" /></Match>
                    </Switch>
                  </svg>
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
            <div id={detailID} data-slot="notification-detail" hidden={!state.expanded}>
              <Show when={state.expanded}>
                <Show when={markdown()} fallback={<pre data-scrollable>{detail()}</pre>}>
                  <div data-scrollable data-slot="notification-markdown">
                    <Markdown text={formatted()} />
                  </div>
                </Show>
              </Show>
            </div>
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
