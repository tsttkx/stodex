import type { Config, StodexClient } from "@stodex-ai/sdk/v2/client"
import { createStore, produce, reconcile } from "solid-js/store"
import { createEffect, createMemo, on, onCleanup } from "solid-js"
import { createSimpleContext } from "@stodex-ai/ui/context"
import { persisted } from "@/utils/persist"
import { isWebInterface, usePlatform } from "./platform"

export interface NotificationSettings {
  agent: boolean
  permissions: boolean
  errors: boolean
}

export interface SoundSettings {
  agentEnabled: boolean
  agent: string
  permissionsEnabled: boolean
  permissions: string
  errorsEnabled: boolean
  errors: string
}

export interface Settings {
  general: {
    autoSave: boolean
    releaseNotes: boolean
    followup: "queue" | "steer"
    showFileTree: boolean
    showNavigation: boolean
    showSearch: boolean
    showStatus: boolean
    showTerminal: boolean
    showReasoningSummaries: boolean
    shellToolPartsExpanded: boolean
    editToolPartsExpanded: boolean
    showCustomAgents: boolean
    mobileTitlebarPosition: "top" | "bottom"
  }
  appearance: {
    fontSize: number
    messageFontSize?: number
    mono: string
    sans: string
    terminal: string
  }
  keybinds: Record<string, string>
  pendingFonts?: Config["fonts"]
  permissions: {
    autoApprove: boolean
  }
  notifications: NotificationSettings
  sounds: SoundSettings
}

export const monoDefault = "System Mono"
export const messageFontSizes = ["default", ...Array.from({ length: 13 }, (_, i) => String(12 + i))]
export const sansDefault = "Inter + Noto Sans SC"
export const terminalDefault = "JetBrainsMono Nerd Font Mono"

const monoFallback =
  'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace'
const sansFallback =
  '"Inter", "Noto Sans SC", "Noto Sans SC Variable", "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", system-ui, sans-serif'
const terminalFallback =
  '"JetBrainsMono Nerd Font Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace'

const monoBase = monoFallback
const sansBase = sansFallback
const terminalBase = terminalFallback

function input(font: string | undefined) {
  return font ?? ""
}

function family(font: string) {
  if (/^[\w-]+$/.test(font)) return font
  return `"${font.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
}

function stack(font: string | undefined, base: string) {
  const value = font?.trim() ?? ""
  if (!value) return base
  return `${family(value)}, ${base}`
}

export function monoInput(font: string | undefined) {
  return input(font)
}

export function sansInput(font: string | undefined) {
  return input(font)
}

export function monoFontFamily(font: string | undefined) {
  return stack(font, monoBase)
}

export function sansFontFamily(font: string | undefined) {
  return stack(font, sansBase)
}

export function terminalInput(font: string | undefined) {
  return input(font)
}

export function terminalFontFamily(font: string | undefined) {
  return stack(font, terminalBase)
}

const defaultSettings: Settings = {
  general: {
    autoSave: true,
    releaseNotes: true,
    followup: "steer",
    showFileTree: false,
    showNavigation: false,
    showSearch: false,
    showStatus: false,
    showTerminal: false,
    showReasoningSummaries: false,
    shellToolPartsExpanded: false,
    editToolPartsExpanded: false,
    showCustomAgents: false,
    mobileTitlebarPosition: "top",
  },
  appearance: {
    fontSize: 14,
    mono: "",
    sans: "",
    terminal: "",
  },
  keybinds: {},
  permissions: {
    autoApprove: false,
  },
  notifications: {
    agent: true,
    permissions: true,
    errors: false,
  },
  sounds: {
    agentEnabled: true,
    agent: "staplebops-01",
    permissionsEnabled: true,
    permissions: "staplebops-02",
    errorsEnabled: true,
    errors: "nope-03",
  },
}

function withFallback<T>(read: () => T | undefined, fallback: T) {
  return createMemo(() => read() ?? fallback)
}

export const { use: useSettings, provider: SettingsProvider } = createSimpleContext({
  name: "Settings",
  gate: false,
  init: (props: { fontClient?: () => StodexClient | undefined; onFontSaveError?: () => void }) => {
    const platform = usePlatform()
    const [store, setStore, _, ready] = persisted(
      "settings.v3",
      createStore<Settings>({
        ...defaultSettings,
        general: { ...defaultSettings.general, followup: isWebInterface(platform) ? "queue" : "steer" },
      }),
    )
    type Fonts = NonNullable<Config["fonts"]>
    let saveFont: ((patch: Fonts) => void) | undefined
    createEffect(
      on(
        () => (ready() ? props.fontClient?.() : undefined),
        (client) => {
          if (!client) return
          let active = true
          let writing = false
          let configState: "loading" | "unavailable" | "ready" = "loading"
          // Serialize writes from text inputs and coalesce edits while a write is in flight.
          const flush = async () => {
            if (writing || configState !== "ready") return
            writing = true
            try {
              while (active && store.pendingFonts && Object.keys(store.pendingFonts).length) {
                const fonts = { ...store.pendingFonts }
                const result = await client.global.config.update(
                  { config: { fonts } },
                  { throwOnError: true, keepalive: true },
                )
                if (!active) return
                if (!Object.entries(fonts).every(([key, value]) => result.data?.fonts?.[key as keyof Fonts] === value))
                  throw new Error("Font preferences were not saved")
                for (const key of Object.keys(fonts) as (keyof Fonts)[])
                  if (store.pendingFonts?.[key] === fonts[key]) setStore("pendingFonts", key, undefined)
              }
            } catch {
              if (active) props.onFontSaveError?.()
            } finally {
              writing = false
            }
          }
          saveFont = (patch) => {
            setStore("pendingFonts", (previous) => ({ ...previous, ...patch }))
            if (configState === "unavailable") void load()
            else void flush()
          }
          const load = async () => {
            configState = "loading"
            const result = await client.global.config
              .get({ headers: { "Cache-Control": "no-cache" }, throwOnError: true })
              .catch(() => undefined)
            if (!active) return
            if (!result?.data) {
              configState = "unavailable"
              if (Object.keys(store.pendingFonts ?? {}).length) props.onFontSaveError?.()
              return
            }
            const fonts = result.data.fonts ?? {}
            configState = "ready"
            const migrate: Fonts = {}
            for (const key of ["messageFontSize", "mono", "sans", "terminal"] as const) {
              if (store.pendingFonts?.[key] !== undefined) continue
              if (key === "messageFontSize") {
                const size = fonts.messageFontSize
                if (size !== undefined) setStore("appearance", key, size === "default" ? undefined : size)
                else if (store.appearance?.messageFontSize) migrate.messageFontSize = store.appearance.messageFontSize
                continue
              }
              const family = fonts[key]
              if (family !== undefined) setStore("appearance", key, family)
              else if (store.appearance?.[key]) migrate[key] = store.appearance[key]
            }
            if (Object.keys(migrate).length) saveFont?.(migrate)
            else void flush()
          }
          void load()
          onCleanup(() => {
            active = false
            saveFont = undefined
          })
        },
      ),
    )
    const showFileTree = withFallback(() => store.general?.showFileTree, defaultSettings.general.showFileTree)
    const showSearch = withFallback(() => store.general?.showSearch, defaultSettings.general.showSearch)
    const showStatus = withFallback(() => store.general?.showStatus, defaultSettings.general.showStatus)
    const showCustomAgents = withFallback(
      () => store.general?.showCustomAgents,
      defaultSettings.general.showCustomAgents,
    )
    createEffect(() => {
      if (typeof document === "undefined") return
      const root = document.documentElement
      root.style.setProperty("--font-family-mono", monoFontFamily(store.appearance?.mono))
      root.style.setProperty("--font-family-sans", sansFontFamily(store.appearance?.sans))
      if (isWebInterface(platform)) {
        root.style.setProperty("--web-code-font", store.appearance?.mono?.trim() ? monoFontFamily(store.appearance.mono) : "")
        const size = store.appearance?.messageFontSize
        root.style.setProperty("--web-message-font-size", size ? `${size}px` : "")
      }
    })

    createEffect(() => {
      if (isWebInterface(platform)) return
      if (store.general?.followup !== "queue") return
      setStore("general", "followup", "steer")
    })

    return {
      ready,
      get current() {
        return store
      },
      general: {
        autoSave: withFallback(() => store.general?.autoSave, defaultSettings.general.autoSave),
        setAutoSave(value: boolean) {
          setStore("general", "autoSave", value)
        },
        releaseNotes: withFallback(() => store.general?.releaseNotes, defaultSettings.general.releaseNotes),
        setReleaseNotes(value: boolean) {
          setStore("general", "releaseNotes", value)
        },
        followup: withFallback(
          () => (!isWebInterface(platform) && store.general?.followup === "queue" ? "steer" : store.general?.followup),
          defaultSettings.general.followup,
        ),
        setFollowup(value: "queue" | "steer") {
          setStore("general", "followup", !isWebInterface(platform) && value === "queue" ? "steer" : value)
        },
        showFileTree,
        setShowFileTree(value: boolean) {
          setStore("general", "showFileTree", value)
        },
        showNavigation: withFallback(() => store.general?.showNavigation, defaultSettings.general.showNavigation),
        setShowNavigation(value: boolean) {
          setStore("general", "showNavigation", value)
        },
        showSearch,
        setShowSearch(value: boolean) {
          setStore("general", "showSearch", value)
        },
        showStatus,
        setShowStatus(value: boolean) {
          setStore("general", "showStatus", value)
        },
        showTerminal: withFallback(() => store.general?.showTerminal, defaultSettings.general.showTerminal),
        setShowTerminal(value: boolean) {
          setStore("general", "showTerminal", value)
        },
        showReasoningSummaries: withFallback(
          () => store.general?.showReasoningSummaries,
          defaultSettings.general.showReasoningSummaries,
        ),
        setShowReasoningSummaries(value: boolean) {
          setStore("general", "showReasoningSummaries", value)
        },
        shellToolPartsExpanded: withFallback(
          () => store.general?.shellToolPartsExpanded,
          defaultSettings.general.shellToolPartsExpanded,
        ),
        setShellToolPartsExpanded(value: boolean) {
          setStore("general", "shellToolPartsExpanded", value)
        },
        editToolPartsExpanded: withFallback(
          () => store.general?.editToolPartsExpanded,
          defaultSettings.general.editToolPartsExpanded,
        ),
        setEditToolPartsExpanded(value: boolean) {
          setStore("general", "editToolPartsExpanded", value)
        },
        showCustomAgents,
        setShowCustomAgents(value: boolean) {
          setStore("general", "showCustomAgents", value)
        },
        mobileTitlebarPosition: withFallback(
          () => store.general?.mobileTitlebarPosition,
          defaultSettings.general.mobileTitlebarPosition,
        ),
        setMobileTitlebarPosition(value: "top" | "bottom") {
          setStore("general", "mobileTitlebarPosition", value)
        },
        newLayoutDesigns: () => true,
      },
      visibility: {
        fileTree: showFileTree,
        search: showSearch,
        status: showStatus,
        customAgents: showCustomAgents,
      },
      appearance: {
        messageFontSize: () => store.appearance?.messageFontSize,
        setMessageFontSize(value: number | undefined) {
          saveFont?.({ messageFontSize: value ?? "default" })
          setStore("appearance", "messageFontSize", value)
        },
        fontSize: withFallback(() => store.appearance?.fontSize, defaultSettings.appearance.fontSize),
        setFontSize(value: number) {
          setStore("appearance", "fontSize", value)
        },
        font: withFallback(() => store.appearance?.mono, defaultSettings.appearance.mono),
        setFont(value: string) {
          saveFont?.({ mono: value.trim() ? value : "" })
          setStore("appearance", "mono", value.trim() ? value : "")
        },
        uiFont: withFallback(() => store.appearance?.sans, defaultSettings.appearance.sans),
        setUIFont(value: string) {
          saveFont?.({ sans: value.trim() ? value : "" })
          setStore("appearance", "sans", value.trim() ? value : "")
        },
        terminalFont: withFallback(() => store.appearance?.terminal, defaultSettings.appearance.terminal),
        setTerminalFont(value: string) {
          saveFont?.({ terminal: value.trim() ? value : "" })
          setStore("appearance", "terminal", value.trim() ? value : "")
        },
      },
      keybinds: {
        get: (action: string) => store.keybinds?.[action],
        set(action: string, keybind: string) {
          setStore("keybinds", action, keybind)
        },
        reset(action: string) {
          if (!Object.hasOwn(store.keybinds, action)) return
          setStore(
            "keybinds",
            produce((draft) => {
              delete draft[action]
            }),
          )
        },
        resetAll() {
          setStore("keybinds", reconcile({}))
        },
      },
      permissions: {
        autoApprove: withFallback(() => store.permissions?.autoApprove, defaultSettings.permissions.autoApprove),
        setAutoApprove(value: boolean) {
          setStore("permissions", "autoApprove", value)
        },
      },
      notifications: {
        agent: withFallback(() => store.notifications?.agent, defaultSettings.notifications.agent),
        setAgent(value: boolean) {
          setStore("notifications", "agent", value)
        },
        permissions: withFallback(() => store.notifications?.permissions, defaultSettings.notifications.permissions),
        setPermissions(value: boolean) {
          setStore("notifications", "permissions", value)
        },
        errors: withFallback(() => store.notifications?.errors, defaultSettings.notifications.errors),
        setErrors(value: boolean) {
          setStore("notifications", "errors", value)
        },
      },
      sounds: {
        agentEnabled: withFallback(() => store.sounds?.agentEnabled, defaultSettings.sounds.agentEnabled),
        setAgentEnabled(value: boolean) {
          setStore("sounds", "agentEnabled", value)
        },
        agent: withFallback(() => store.sounds?.agent, defaultSettings.sounds.agent),
        setAgent(value: string) {
          setStore("sounds", "agent", value)
        },
        permissionsEnabled: withFallback(
          () => store.sounds?.permissionsEnabled,
          defaultSettings.sounds.permissionsEnabled,
        ),
        setPermissionsEnabled(value: boolean) {
          setStore("sounds", "permissionsEnabled", value)
        },
        permissions: withFallback(() => store.sounds?.permissions, defaultSettings.sounds.permissions),
        setPermissions(value: string) {
          setStore("sounds", "permissions", value)
        },
        errorsEnabled: withFallback(() => store.sounds?.errorsEnabled, defaultSettings.sounds.errorsEnabled),
        setErrorsEnabled(value: boolean) {
          setStore("sounds", "errorsEnabled", value)
        },
        errors: withFallback(() => store.sounds?.errors, defaultSettings.sounds.errors),
        setErrors(value: string) {
          setStore("sounds", "errors", value)
        },
      },
    }
  },
})
