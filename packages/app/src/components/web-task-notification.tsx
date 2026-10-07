import { onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { Icon } from "@stodex-ai/ui/icon"
import { IconButtonV2 } from "@stodex-ai/ui/v2/icon-button-v2"
import { useI18n } from "@stodex-ai/ui/context/i18n"
import { showToast } from "@/utils/toast"
import type { webTaskNotification } from "@/utils/web-task-notification"

export function WebTaskNotification(props: { notification: NonNullable<ReturnType<typeof webTaskNotification>> }) {
  const i18n = useI18n()
  const [state, setState] = createStore({ copied: false })
  let timer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(timer))
  const label = () => i18n.t(state.copied ? "ui.message.copied" : "ui.message.copy")
  return (
    <div
      data-component="web-task-notification"
      data-status={props.notification.status}
      data-timeline-part-id={props.notification.partID}
    >
      <span data-slot="notification-status" aria-hidden="true">
        ●
      </span>
      <span data-slot="notification-summary">{props.notification.summary}</span>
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
  )
}
