import { Component, createEffect, createSignal, For, onCleanup, onMount, Show, Suspense, type ParentProps } from "solid-js"
import { createStore } from "solid-js/store"
import { Root, useDialogContext } from "@kobalte/core/dialog"
import { createMediaQuery } from "@solid-primitives/media"
import { Dialog, DialogHeader, DialogTitle } from "@stodex-ai/ui/v2/dialog-v2"
import { TabsV2 } from "@stodex-ai/ui/v2/tabs-v2"
import Bell from "lucide-solid/icons/bell"
import Anchor from "lucide-solid/icons/anchor"
import Cable from "lucide-solid/icons/cable"
import ChevronLeft from "lucide-solid/icons/chevron-left"
import Box from "lucide-solid/icons/box"
import HardDrive from "lucide-solid/icons/hard-drive"
import Keyboard from "lucide-solid/icons/keyboard"
import Monitor from "lucide-solid/icons/monitor"
import Search from "lucide-solid/icons/search"
import Server from "lucide-solid/icons/server"
import Settings from "lucide-solid/icons/settings"
import Sun from "lucide-solid/icons/sun"
import Terminal from "lucide-solid/icons/terminal"
import WandSparkles from "lucide-solid/icons/wand-sparkles"
import { useLanguage } from "@/context/language"
import { isWebInterface, usePlatform } from "@/context/platform"
import { SettingsGeneralV2 } from "./general"
import { SettingsStorage } from "./storage"
import { SettingsKeybinds } from "../settings-keybinds"
import { SettingsModelsV2 } from "./models"
import "./settings-v2.css"
import { SettingsServersV2 } from "./servers"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { SettingsCapabilities, type WebCapabilityScope } from "./capabilities"
import { WebLoading } from "../web-loading"
import { ResourceLibrary } from "./resource-library"
import { useGlobal } from "@/context/global"
import { useServerSDK } from "@/context/server-sdk"
import { ServerConnection } from "@/context/server"

export const DialogSettings: Component<{
  sessionID?: string
  projectDirectory?: string
  defaultValue?: string
  capabilityScope?: WebCapabilityScope
  skillModes?: boolean
  embedded?: boolean
  onClose?: () => void
}> = (props) => {
  const language = useLanguage()
  const platform = usePlatform()
  const compact = createMediaQuery("(max-width: 639px)")
  const global = useGlobal()
  const sdk = useServerSDK()
  const version = () =>
    platform.platform === "web" ? global.servers.health[ServerConnection.key(sdk().server)]?.version : platform.version
  const modal = useDialogContext()
  createEffect(() => {
    if (props.capabilityScope?.current?.() === false && modal.isOpen()) modal.close()
  })
  const initialTab = () => ["providers", "new-provider", "media-models"].includes(props.defaultValue ?? "") ? "models" : props.defaultValue ?? "general"
  const [tab, setTab] = createSignal(initialTab())
  const [skillModes, setSkillModes] = createSignal(!!props.skillModes)
  const [modeScope, setModeScope] = createSignal<WebCapabilityScope>()
  createEffect(() => {
    if (props.embedded && props.defaultValue) setTab(initialTab())
  })
  const [navigation, setNavigation] = createStore({ query: "" })
  const groups = [
    {
      title: "settings.section.desktop",
      items: [
        { value: "general", label: "settings.tab.general", icon: Settings },
        { value: "appearance", label: "settings.general.section.appearance", icon: Sun },
        { value: "notifications", label: "settings.general.section.notifications", icon: Bell },
        { value: "shortcuts", label: "settings.tab.shortcuts", icon: Keyboard },
      ],
    },
    {
      title: "settings.section.server",
      items: [
        { value: "servers", label: "status.popover.tab.servers", icon: Server },
        { value: "models", label: "settings.models.title", icon: Box },
        { value: "computer-control", label: "settings.computer.title", icon: Monitor, web: true },
        { value: "mcp", label: "settings.mcp.title", icon: Cable, web: true },
        { value: "skills", label: "web.skills.title", icon: WandSparkles, web: true },
        { value: "commands", label: "settings.commands.title", icon: Terminal, web: true },
        { value: "hooks", label: "web.hooks.title", icon: Anchor, web: true },
      ],
    },
    { title: "settings.storage.group", items: [
      { value: "storage", label: "settings.storage.title", icon: HardDrive, local: true },
    ] },
  ] as const
  const matches = (item: (typeof groups)[number]["items"][number]) =>
    (!("local" in item) || !!platform.materialsStorage) &&
    (!("web" in item) || isWebInterface(platform)) &&
    (!isWebInterface(platform) ||
      `${language.t(item.label)} ${item.value}`
        .toLocaleLowerCase()
        .includes(navigation.query.trim().toLocaleLowerCase()))

  const content = () => (
    <>
      <Show when={isWebInterface(platform) && !props.embedded}>
        <DialogHeader closeLabel={language.t("common.close")}>
          <DialogTitle>{language.t("sidebar.settings")}</DialogTitle>
        </DialogHeader>
      </Show>
      <TabsV2
        orientation={isWebInterface(platform) && compact() ? "horizontal" : "vertical"}
        variant="settings"
        value={tab()}
        onChange={setTab}
        class="settings-v2"
      >
        <TabsV2.List>
          <Show when={props.embedded || isWebInterface(platform)}>
            <div class="settings-navigation-head">
              <Show when={props.embedded}><h1>{language.t("sidebar.settings")}</h1></Show>
              <label class="settings-navigation-search">
                <Search size={14} strokeWidth={1.65} aria-hidden="true" />
                <input
                  type="search"
                  data-kb-top-layer
                  autocomplete="off"
                  spellcheck={false}
                  aria-label={language.t("settings.navigation.search")}
                  placeholder={language.t("common.search.placeholder")}
                  value={navigation.query}
                  onInput={(event) => setNavigation("query", event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.isComposing) return
                    if (event.key === "Escape") {
                      event.preventDefault()
                      event.stopPropagation()
                      if (navigation.query) return setNavigation("query", "")
                      props.onClose?.()
                    }
                    if (event.key === "ArrowDown") {
                      event.preventDefault()
                      event.currentTarget
                        .closest('[data-slot="tabs-v2-list"]')
                        ?.querySelector<HTMLButtonElement>('[role="tab"]')
                        ?.focus()
                    }
                  }}
                />
              </label>
            </div>
          </Show>
          <div class="settings-v2-nav-group flex flex-col justify-between h-full w-full">
            <div class="settings-v2-nav-group flex flex-col gap-3 w-full">
              <For each={groups}>
                {(group) => (
                  <Show when={group.items.some(matches)}>
                    <div class="settings-v2-nav-group flex flex-col gap-1.5">
                      <TabsV2.SectionTitle>{language.t(group.title)}</TabsV2.SectionTitle>
                      <div class="settings-v2-nav-group flex flex-col gap-1.5 w-full">
                        <For each={group.items.filter(matches)}>
                          {(item) => (
                            <TabsV2.Trigger value={item.value}>
                              <item.icon size={15} strokeWidth={1.65} aria-hidden="true" />
                              {language.t(item.label)}
                            </TabsV2.Trigger>
                          )}
                        </For>
                      </div>
                    </div>
                  </Show>
                )}
              </For>
              <Show when={isWebInterface(platform) && !groups.some((group) => group.items.some(matches))}>
                <p class="settings-navigation-empty" role="status">
                  {language.t("settings.navigation.empty")}
                </p>
              </Show>
            </div>
            <div class="settings-v2-nav-footer">
              <span>{isWebInterface(platform) ? "Stodex" : language.t("app.name.desktop")}</span>
              <Show when={version()}>{(value) => <span>v{value()}</span>}</Show>
            </div>
          </div>
        </TabsV2.List>
        <SettingsPanel value="general">
          <SettingsGeneralV2 sessionID={props.sessionID} />
        </SettingsPanel>
        <For each={["appearance", "notifications"] as const}>{section =>
          <SettingsPanel value={section}>
            <SettingsGeneralV2 section={section} sessionID={props.sessionID} />
          </SettingsPanel>
        }</For>
        <Show when={platform.materialsStorage}>
          <SettingsPanel value="storage"><SettingsStorage /></SettingsPanel>
        </Show>
        <SettingsPanel value="shortcuts">
          <SettingsKeybinds v2 />
        </SettingsPanel>
        <SettingsPanel value="servers">
          <SettingsServersV2 />
        </SettingsPanel>
        <SettingsPanel value="models">
          <SettingsModelsV2 newProvider={props.defaultValue === "new-provider"} />
        </SettingsPanel>
        <Show when={isWebInterface(platform)}>
          <SettingsPanel value="computer-control" class="settings-v2-computer-panel">
            <SettingsCapabilities
              kind="computer-control"
              projectDirectory={props.projectDirectory}
              onClose={props.embedded ? props.onClose : undefined}
              sessionID={props.sessionID}
              capabilityScope={props.capabilityScope}
            />
          </SettingsPanel>
          <For each={Object.entries({ mcp: "mcp", skills: "skill", commands: "command", hooks: "hook" } as const)}>
            {([value, kind]) => <SettingsPanel value={value} class="resource-panel">
              <Show when={tab() === value}>
                <Show when={kind === "skill" && skillModes()} fallback={
                  <ResourceLibrary kind={kind} sessionID={props.sessionID} projectDirectory={props.projectDirectory} capabilityScope={props.capabilityScope} openSkillModes={owner => { setModeScope(owner); setSkillModes(true) }} />
                }>
                  <button class="resource-modes-back" onClick={() => setSkillModes(false)}><ChevronLeft size={15} strokeWidth={1.65} />{language.t("web.skills.title")}</button>
                  <SettingsCapabilities kind="skills" sessionID={props.sessionID} capabilityScope={modeScope() ?? props.capabilityScope} onClose={props.embedded ? props.onClose : undefined} />
                </Show>
              </Show>
            </SettingsPanel>}
          </For>
        </Show>
      </TabsV2>
    </>
  )
  return (
    <Show
      when={props.embedded}
      fallback={
        <Dialog
          size="x-large"
          variant="settings"
          class="settings-v2-dialog"
          classList={{ "settings-v2-web": isWebInterface(platform) }}
        >
          {content()}
        </Dialog>
      }
    >
      <section class="settings-v2-page settings-v2-web" aria-label={language.t("sidebar.settings")}>
        {content()}
      </section>
    </Show>
  )
}

function SettingsPanel(props: ParentProps<{ value: string; class?: string }>) {
  return (
    <TabsV2.Content value={props.value} class={["settings-v2-panel", props.class].filter(Boolean).join(" ")}>
      <Suspense fallback={<WebLoading fill />}>{props.children}</Suspense>
    </TabsV2.Content>
  )
}

export function SettingsPage(props: { sessionID?: string; projectDirectory?: string; defaultValue?: string; onClose: () => void }) {
  const dialog = useDialog()
  onMount(() => {
    const previous = document.activeElement
    document
      .querySelector<HTMLButtonElement>('.settings-v2-page [role="tab"][aria-selected="true"]')
      ?.focus({ preventScroll: true })
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || dialog.active) return
      if (event.target instanceof Element && event.target.closest("[data-kb-top-layer]")) return
      // Portalled menus may have no focusable item while their directory loads.
      const popup = document
        .querySelector('.settings-v2-page [aria-haspopup][aria-expanded="true"][aria-controls]')
        ?.getAttribute("aria-controls")
      if (popup && document.getElementById(popup)?.matches('[role="menu"][data-expanded]')) return
      event.preventDefault()
      props.onClose()
    }
    window.addEventListener("keydown", escape, { capture: true })
    onCleanup(() => {
      window.removeEventListener("keydown", escape, { capture: true })
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
    })
  })
  return (
    <Root
      modal={false}
      open
      onOpenChange={(open) => {
        if (!open) props.onClose()
      }}
    >
      <DialogSettings sessionID={props.sessionID} projectDirectory={props.projectDirectory} defaultValue={props.defaultValue} embedded onClose={props.onClose} />
    </Root>
  )
}
