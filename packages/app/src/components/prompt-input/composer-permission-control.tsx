import { For, createMemo } from "solid-js"
import { ButtonV2 } from "@stodex-ai/ui/v2/button-v2"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import { Icon } from "@stodex-ai/ui/icon"
import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { usePermission } from "@/context/permission"
import { permissionModes } from "@/context/permission-mode"
import { useLanguage } from "@/context/language"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { showToast } from "@/utils/toast"

const modeIcons = {
  default: "shield",
  acceptEdits: "pencil-line",
  plan: "list-todo",
  auto: "bot",
  bypassPermissions: "shield",
  dontAsk: "shield",
} as const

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
        data-mode={mode()}
        aria-label={`${language.t("settings.permissions.title")}: ${language.t(`permission.mode.${mode()}`)}`}
        aria-busy={permission.saving(props.sessionID, sdk().directory)}
        disabled={managed() || permission.saving(props.sessionID, sdk().directory)}
        title={managed() ? language.t("permission.mode.managed") : language.t(`permission.mode.${mode()}`)}
      >
        <InterfaceIcon name={modeIcons[mode()]} size={16} data-slot="icon-svg" />
        <span>{language.t(`permission.mode.${mode()}`)}</span>
        <Icon name="chevron-down" size="small" />
      </MenuV2.Trigger>
      <MenuV2.Portal>
        <MenuV2.Content class="web-permission-menu">
          <MenuV2.RadioGroup
            value={mode()}
            onChange={(value) => {
              const selected = permissionModes.find((mode) => mode === value)
              if (!selected || selected === mode()) return
              void permission.setMode(selected, props.sessionID, sdk().directory).catch((error: unknown) => {
                showToast({
                  title: language.t("permission.mode.saveFailed"),
                  description: error instanceof Error ? error.message : language.t("common.requestFailed"),
                })
              })
            }}
          >
            <For each={permissionModes}>
              {(value) => (
                <MenuV2.RadioItem value={value} aria-label={language.t(`permission.mode.${value}`)} closeOnSelect>
                  <span class="web-permission-label">
                    <InterfaceIcon name={modeIcons[value]} size={16} />
                    {language.t(`permission.mode.${value}`)}
                  </span>
                  <span class="web-permission-description">{language.t(`permission.mode.${value}.description`)}</span>
                </MenuV2.RadioItem>
              )}
            </For>
          </MenuV2.RadioGroup>
        </MenuV2.Content>
      </MenuV2.Portal>
    </MenuV2>
  )
}
