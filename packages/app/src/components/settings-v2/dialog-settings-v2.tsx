import { Component, createEffect, createSignal, Show, startTransition } from "solid-js"
import { useDialogContext } from "@kobalte/core/dialog"
import { createMediaQuery } from "@solid-primitives/media"
import { Dialog, DialogHeader, DialogTitle } from "@stodex-ai/ui/v2/dialog-v2"
import { TabsV2 } from "@stodex-ai/ui/v2/tabs-v2"
import { Icon } from "@stodex-ai/ui/icon"
import { useLanguage } from "@/context/language"
import { isWebInterface, usePlatform } from "@/context/platform"
import { SettingsGeneralV2 } from "./general"
import { SettingsKeybinds } from "../settings-keybinds"
import { SettingsProvidersV2 } from "./providers"
import { SettingsModelsV2 } from "./models"
import "./settings-v2.css"
import { SettingsServersV2 } from "./servers"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { SettingsCapabilities, type WebCapabilityScope } from "./capabilities"
import { useGlobal } from "@/context/global"
import { useServerSDK } from "@/context/server-sdk"
import { ServerConnection } from "@/context/server"

export const DialogSettings: Component<{
  sessionID?: string
  defaultValue?: string
  capabilityScope?: WebCapabilityScope
}> = (props) => {
  const language = useLanguage()
  const platform = usePlatform()
  const compact = createMediaQuery("(max-width: 639px)")
  const global = useGlobal()
  const sdk = useServerSDK()
  const version = () =>
    platform.platform === "web" ? global.servers.health[ServerConnection.key(sdk().server)]?.version : platform.version
  const dialog = useDialog()
  const modal = useDialogContext()
  createEffect(() => {
    if (props.capabilityScope?.current?.() === false && modal.isOpen()) modal.close()
  })
  const [tab, setTab] = createSignal(props.defaultValue ?? "general")

  const showProviders = () => {
    if (props.capabilityScope?.current?.() === false || !modal.isOpen()) return
    void dialog.show(() => (
      <DialogSettings sessionID={props.sessionID} defaultValue="providers" capabilityScope={props.capabilityScope} />
    ))
  }

  return (
    <Dialog
      size="x-large"
      variant="settings"
      class="settings-v2-dialog"
      classList={{ "settings-v2-web": isWebInterface(platform) }}
    >
      <Show when={isWebInterface(platform)}>
        <DialogHeader closeLabel={language.t("common.close")}>
          <DialogTitle>{language.t("sidebar.settings")}</DialogTitle>
        </DialogHeader>
      </Show>
      <TabsV2
        orientation={isWebInterface(platform) && compact() ? "horizontal" : "vertical"}
        variant="settings"
        value={tab()}
        onChange={(value) => void startTransition(() => setTab(value))}
        class="settings-v2"
      >
        <TabsV2.List>
          <div class="settings-v2-nav-group flex flex-col justify-between h-full w-full">
            <div class="settings-v2-nav-group flex flex-col gap-3 w-full">
              <div class="settings-v2-nav-group flex flex-col gap-3">
                <div class="settings-v2-nav-group flex flex-col gap-1.5">
                  <TabsV2.SectionTitle>{language.t("settings.section.desktop")}</TabsV2.SectionTitle>
                  <div class="settings-v2-nav-group flex flex-col gap-1.5 w-full">
                    <TabsV2.Trigger value="general">
                      <Icon name="sliders" />
                      {language.t("settings.tab.general")}
                    </TabsV2.Trigger>
                    <TabsV2.Trigger value="shortcuts">
                      <Icon name="keyboard" />
                      {language.t("settings.tab.shortcuts")}
                    </TabsV2.Trigger>
                  </div>
                </div>

                <div class="settings-v2-nav-group flex flex-col gap-1.5">
                  <TabsV2.SectionTitle>{language.t("settings.section.server")}</TabsV2.SectionTitle>
                  <div class="settings-v2-nav-group flex flex-col gap-1.5 w-full">
                    <TabsV2.Trigger value="servers">
                      <Icon name="server" />
                      {language.t("status.popover.tab.servers")}
                    </TabsV2.Trigger>
                    <TabsV2.Trigger value="providers">
                      <Icon name="providers" />
                      {language.t("settings.providers.title")}
                    </TabsV2.Trigger>
                    <TabsV2.Trigger value="models">
                      <Icon name="models" />
                      {language.t("settings.models.title")}
                    </TabsV2.Trigger>
                    <Show when={isWebInterface(platform)}>
                      <TabsV2.Trigger value="computer-control">
                        <svg
                          width="18"
                          height="18"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="1.6"
                          stroke-linecap="round"
                          aria-hidden="true"
                        >
                          <rect x="3" y="4" width="18" height="13" rx="3" />
                          <path d="M12 17v3m-4 0h8" />
                        </svg>
                        {language.t("settings.computer.title")}
                      </TabsV2.Trigger>
                      <TabsV2.Trigger value="skills">
                        <Icon name="code" />
                        {language.t("web.skills.title")}
                      </TabsV2.Trigger>
                      <TabsV2.Trigger value="mcp">
                        <Icon name="mcp" />
                        MCP
                      </TabsV2.Trigger>
                    </Show>
                  </div>
                </div>
              </div>
            </div>
            <div class="settings-v2-nav-footer">
              <span>{isWebInterface(platform) ? "Stodex" : language.t("app.name.desktop")}</span>
              <Show when={version()}>{(value) => <span>v{value()}</span>}</Show>
            </div>
          </div>
        </TabsV2.List>
        <TabsV2.Content value="general" class="settings-v2-panel">
          <SettingsGeneralV2 sessionID={props.sessionID} />
        </TabsV2.Content>
        <TabsV2.Content value="shortcuts" class="settings-v2-panel">
          <SettingsKeybinds v2 />
        </TabsV2.Content>
        <TabsV2.Content value="servers" class="settings-v2-panel">
          <SettingsServersV2 />
        </TabsV2.Content>
        <TabsV2.Content value="providers" class="settings-v2-panel">
          <SettingsProvidersV2 onBack={showProviders} />
        </TabsV2.Content>
        <TabsV2.Content value="models" class="settings-v2-panel">
          <SettingsModelsV2 />
        </TabsV2.Content>
        <Show when={isWebInterface(platform)}>
          <TabsV2.Content value="computer-control" class="settings-v2-panel settings-v2-computer-panel">
            <SettingsCapabilities
              kind="computer-control"
              sessionID={props.sessionID}
              capabilityScope={props.capabilityScope}
            />
          </TabsV2.Content>
          <TabsV2.Content value="skills" class="settings-v2-panel">
            <SettingsCapabilities kind="skills" sessionID={props.sessionID} capabilityScope={props.capabilityScope} />
          </TabsV2.Content>
          <TabsV2.Content value="mcp" class="settings-v2-panel">
            <SettingsCapabilities kind="mcp" sessionID={props.sessionID} capabilityScope={props.capabilityScope} />
          </TabsV2.Content>
        </Show>
      </TabsV2>
    </Dialog>
  )
}
