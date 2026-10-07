import { For, Show } from "solid-js"
import type { PermissionRequest } from "@stodex-ai/sdk/v2"
import { Button } from "@stodex-ai/ui/button"
import { DockPrompt } from "@stodex-ai/session-ui/dock-prompt"
import { Icon } from "@stodex-ai/ui/icon"
import { useLanguage } from "@/context/language"

export function SessionPermissionDock(props: {
  request: PermissionRequest
  responding: boolean
  onDecide: (response: "once" | "always" | "reject") => void
}) {
  const language = useLanguage()
  const workflow = () => props.request.permission === "workflow.start"
  const workflowDescription = () => {
    const description = props.request.metadata.description
    return typeof description === "string" ? description.trim() : ""
  }
  const workflowSessionScope = () =>
    props.request.metadata.approvalScope === "dynamic-workflow-session" &&
    typeof props.request.metadata.approvalSessionID === "string" &&
    props.request.metadata.approvalSessionID.length > 0

  const toolDescription = () => {
    const key = `settings.permissions.tool.${props.request.permission}.description`
    const value = language.t(key as Parameters<typeof language.t>[0])
    if (value === key) return ""
    return value
  }

  return (
    <DockPrompt
      kind="permission"
      header={
        <div data-slot="permission-row" data-variant="header">
          <span data-slot="permission-icon">
            <Icon name="warning" size="normal" />
          </span>
          <div data-slot="permission-header-title">
            {language.t(workflow() ? "web.workflow.permission.start" : "notification.permission.title")}
          </div>
        </div>
      }
      footer={
        <>
          <div />
          <div data-slot="permission-footer-actions">
            <Button variant="ghost" size="normal" onClick={() => props.onDecide("reject")} disabled={props.responding}>
              {language.t("ui.permission.deny")}
            </Button>
            <Button
              variant="secondary"
              size="normal"
              onClick={() => props.onDecide("always")}
              disabled={props.responding}
            >
              {language.t("ui.permission.allowAlways")}
            </Button>
            <Button variant="primary" size="normal" onClick={() => props.onDecide("once")} disabled={props.responding}>
              {language.t("ui.permission.allowOnce")}
            </Button>
          </div>
        </>
      }
    >
      <Show when={workflow() ? workflowDescription() : toolDescription()}>
        <div data-slot="permission-row">
          <span data-slot="permission-spacer" aria-hidden="true" />
          <div data-slot="permission-hint">{workflow() ? workflowDescription() : toolDescription()}</div>
        </div>
      </Show>

      <Show when={workflow() && workflowSessionScope()}>
        <div data-slot="permission-row">
          <span data-slot="permission-spacer" aria-hidden="true" />
          <div data-slot="permission-hint">{language.t("web.workflow.permission.scope")}</div>
        </div>
      </Show>

      <Show when={!workflow() && props.request.patterns.length > 0}>
        <div data-slot="permission-row">
          <span data-slot="permission-spacer" aria-hidden="true" />
          <div data-slot="permission-patterns">
            <For each={props.request.patterns}>
              {(pattern) => <code class="text-12-regular text-text-base break-all">{pattern}</code>}
            </For>
          </div>
        </div>
      </Show>
    </DockPrompt>
  )
}
