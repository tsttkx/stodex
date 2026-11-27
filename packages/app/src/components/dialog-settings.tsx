import { Component, createSignal, Show, Suspense } from "solid-js"
import { Dialog } from "@stodex-ai/ui/dialog"
import { Tabs } from "@stodex-ai/ui/tabs"
import { Icon } from "@stodex-ai/ui/icon"
import { useLanguage } from "@/context/language"
import { isWebInterface, usePlatform } from "@/context/platform"
import { SettingsGeneral } from "./settings-general"
import { SettingsKeybinds } from "./settings-keybinds"
import { SettingsModelsV2 } from "./settings-v2/models"
import { SettingsServers } from "./settings-servers"
import { useGlobal } from "@/context/global"
import { useServerSDK } from "@/context/server-sdk"
import { ServerConnection } from "@/context/server"

export const DialogSettings: Component<{ defaultValue?: string }> = (props) => {
  const language = useLanguage()
  const platform = usePlatform()
  const global = useGlobal()
  const sdk = useServerSDK()
  const version = () =>
    platform.platform === "web" ? global.servers.health[ServerConnection.key(sdk().server)]?.version : platform.version
  const [tab, setTab] = createSignal(["providers", "new-provider"].includes(props.defaultValue ?? "") ? "models" : props.defaultValue ?? "general")

  return (
    <Dialog size="x-large" transition>
      <Tabs
        orientation="vertical"
        variant="settings"
        value={tab()}
        onChange={setTab}
        class="h-full settings-dialog"
      >
        <Tabs.List>
          <div class="flex flex-col justify-between h-full w-full gap-4">
            <div class="flex flex-col gap-3 w-full pt-3">
              <div class="flex flex-col gap-3">
                <div class="flex flex-col gap-1.5">
                  <Tabs.SectionTitle>{language.t("settings.section.desktop")}</Tabs.SectionTitle>
                  <div class="flex flex-col gap-1.5 w-full">
                    <Tabs.Trigger value="general">
                      <Icon name="sliders" />
                      {language.t("settings.tab.general")}
                    </Tabs.Trigger>
                    <Tabs.Trigger value="shortcuts">
                      <Icon name="keyboard" />
                      {language.t("settings.tab.shortcuts")}
                    </Tabs.Trigger>
                    <Tabs.Trigger value="servers">
                      <Icon name="server" />
                      {language.t("status.popover.tab.servers")}
                    </Tabs.Trigger>
                  </div>
                </div>

                <div class="flex flex-col gap-1.5">
                  <Tabs.SectionTitle>{language.t("settings.section.server")}</Tabs.SectionTitle>
                  <div class="flex flex-col gap-1.5 w-full">
                    <Tabs.Trigger value="models">
                      <Icon name="models" />
                      {language.t("settings.models.title")}
                    </Tabs.Trigger>
                  </div>
                </div>
              </div>
            </div>
            <div class="flex flex-col gap-1 pl-1 py-1 text-12-medium text-text-weak">
              <span>{isWebInterface(platform) ? "Stodex" : language.t("app.name.desktop")}</span>
              <Show when={version()}>{(value) => <span class="text-11-regular">v{value()}</span>}</Show>
            </div>
          </div>
        </Tabs.List>
        <Tabs.Content value="general" class="no-scrollbar">
          <SettingsGeneral />
        </Tabs.Content>
        <Tabs.Content value="shortcuts" class="no-scrollbar">
          <SettingsKeybinds />
        </Tabs.Content>
        <Tabs.Content value="servers" class="no-scrollbar">
          <SettingsServers />
        </Tabs.Content>
        <Tabs.Content value="models" class="no-scrollbar">
          <Suspense><SettingsModelsV2 newProvider={props.defaultValue === "new-provider"} /></Suspense>
        </Tabs.Content>
      </Tabs>
    </Dialog>
  )
}
