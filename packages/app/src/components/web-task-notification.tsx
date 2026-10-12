import { createMemo, createUniqueId, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { Icon } from "@stodex-ai/ui/icon"
import { IconButtonV2 } from "@stodex-ai/ui/v2/icon-button-v2"
import { useI18n } from "@stodex-ai/ui/context/i18n"
import { showToast } from "@/utils/toast"
import type { webTaskNotification } from "@/utils/web-task-notification"
import { extractTag } from "@stodex-ai/schema/task-notification-display"
import { useLanguage } from "@/context/language"

export function WebTaskNotification(props: { notification: NonNullable<ReturnType<typeof webTaskNotification>> }) {
  const i18n = useI18n()
  const language = useLanguage()
  const [state, setState] = createStore({ copied: false, expanded: false })
  const detailID = createUniqueId()
  const summary = () => props.notification.summary.split("\n")[0]
  const detail = createMemo(() => {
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
    if (!content || content === props.notification.summary || props.notification.summary.endsWith(`\n${content}`))
      return props.notification.summary
    return `${props.notification.summary}\n\n${content}`
  })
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
      data-timeline-part-id={props.notification.partID}
    >
      <div data-slot="notification-heading">
        <span data-slot="notification-status" aria-hidden="true">
          <Icon name={status().icon} size="small" />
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
        <span data-slot="notification-state">{status().text}</span>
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
                showToast({ title: label(), description: error instanceof Error ? error.message : String(error) }),
              )
          }}
        />
      </div>
      <div id={detailID} data-slot="notification-detail" hidden={!state.expanded}>
        <pre data-scrollable>{detail()}</pre>
      </div>
    </div>
  )
}
