import { For, createMemo } from "solid-js"
import { ButtonV2 } from "@stodex-ai/ui/v2/button-v2"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import { Icon } from "@stodex-ai/ui/icon"
import { usePermission } from "@/context/permission"
import { isPermissionMode, permissionModes } from "@/context/permission-mode"
import { useLanguage } from "@/context/language"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { showToast } from "@/utils/toast"

export function ComposerPermissionControl(props: { sessionID?: string }) {
  const permission = usePermission()
  const language = useLanguage()
  const sdk = useSDK()
  const sync = useSync()
  const mode = () => permission.mode(props.sessionID, sdk().directory)
  const managed = createMemo(() => {
    const metadata = props.sessionID ? sync().session.get(props.sessionID)?.metadata : undefined
    return metadata?.staticWorkflow !== undefined || metadata?.dynamicWorkflow !== undefined
  })

  return (
    <MenuV2 gutter={6} modal={false} placement="top-start">
      <MenuV2.Trigger
        as={ButtonV2}
        type="button"
        variant="ghost-muted"
        size="normal"
        data-action="prompt-permission"
        aria-label={language.t("settings.permissions.title")}
        aria-busy={permission.saving(props.sessionID, sdk().directory)}
        disabled={managed() || permission.saving(props.sessionID, sdk().directory)}
        title={managed() ? language.t("permission.mode.managed") : undefined}
      >
        <Icon name="shield" size="small" />
        <span>{language.t(`permission.mode.${mode()}`)}</span>
        <Icon name="chevron-down" size="small" />
      </MenuV2.Trigger>
      <MenuV2.Portal>
        <MenuV2.Content class="web-permission-menu">
          <MenuV2.RadioGroup
            value={mode()}
            onChange={(value) => {
              if (!isPermissionMode(value) || value === mode()) return
              void permission.setMode(value, props.sessionID, sdk().directory).catch((error: unknown) => {
                showToast({
                  title: language.t("permission.mode.saveFailed"),
                  description: error instanceof Error ? error.message : language.t("common.requestFailed"),
                })
              })
            }}
          >
            <For each={permissionModes}>
              {(value) => (
                <MenuV2.RadioItem value={value} aria-label={language.t(`permission.mode.${value}`)}>
                  <span class="web-permission-label">{language.t(`permission.mode.${value}`)}</span>
                  <span class="web-permission-description">{language.t(`permission.mode.${value}.description`)}</span>
                </MenuV2.RadioItem>
              )}
            </For>
            <For each={["fullAccess", "delegate"] as const}>
              {(value) => (
                <MenuV2.RadioItem value={value} disabled aria-label={language.t(`permission.mode.${value}`)}>
                  <span class="web-permission-label">{language.t(`permission.mode.${value}`)}</span>
                  <span class="web-permission-description">{language.t("permission.mode.unavailable")}</span>
                </MenuV2.RadioItem>
              )}
            </For>
          </MenuV2.RadioGroup>
        </MenuV2.Content>
      </MenuV2.Portal>
    </MenuV2>
  )
}
