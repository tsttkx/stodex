import type { ConfigOutputStyleInfo } from "@opencode-ai/sdk/v2"
import React, { useEffect, useMemo, useRef, useState } from "react"
import { Settings } from "../src-claude/components/Settings/Settings"
import type { OutputStyleConfig } from "../src-claude/constants/outputStyles"
import { useAppState, useSetAppState } from "../src-claude/state/AppState"
import type { LocalJSXCommandContext } from "../src-claude/types/command"
import { DEFAULT_GLOBAL_CONFIG } from "../src-claude/utils/config"
import type { GlobalConfig, ProjectConfig } from "../src-claude/utils/config"
import type { ModelOption } from "../src-claude/utils/model/modelOptions"
import type { SettingsJson } from "../src-claude/utils/settings/types"
import { SettingsBoundaryProvider } from "../src-claude/stodex/settings-boundary"
import type { SettingsBoundary } from "../src-claude/stodex/settings-boundary"
import type { ModelChoice } from "./state"

type Scope = "project" | "global"
type ConfigRecord = Record<string, unknown>
export type ConfigData = { project: ConfigRecord; global: ConfigRecord }

export function ClaudeConfigPanel({
  config,
  models,
  outputStyles,
  onUpdate,
  onDone,
}: {
  config: ConfigData
  models: readonly ModelChoice[]
  agents: readonly { name: string; hidden?: boolean }[]
  outputStyles: readonly ConfigOutputStyleInfo[]
  onUpdate: (scope: Scope, patch: ConfigRecord) => Promise<void>
  onRefresh: () => Promise<ConfigData>
  onDone: (result?: string) => void
}) {
  const [boundary] = useState(() => createSettingsBoundary(config, models, outputStyles, onUpdate))
  const context = useMemo(() => ({
    messages: [],
    options: {
      ideInstallationStatus: null,
      mcpClients: [],
    },
  }) as unknown as LocalJSXCommandContext, [])
  return (
    <SettingsBoundaryProvider value={boundary}>
      <ConfigModelSync initial={stringValue(config.global.model)} onUpdate={onUpdate} />
      <Settings onClose={onDone} context={context} defaultTab="Config" />
    </SettingsBoundaryProvider>
  )
}

function ConfigModelSync({
  initial,
  onUpdate,
}: {
  initial: string | undefined
  onUpdate: (scope: Scope, patch: ConfigRecord) => Promise<void>
}) {
  const model = useAppState((state) => state.mainLoopModel)
  const setAppState = useSetAppState()
  const initialized = useRef(false)
  const previous = useRef<string | null>(initial ?? null)

  useEffect(() => {
    if (!initialized.current) {
      initialized.current = true
      if (model === previous.current) return
      setAppState((state) => ({
        ...state,
        mainLoopModel: previous.current,
        mainLoopModelForSession: null,
      }))
      return
    }
    if (model === previous.current) return
    previous.current = model
    if (model === null) return
    void onUpdate("global", { model }).catch(() => undefined)
  }, [model, onUpdate, setAppState])

  return null
}

export function createSettingsBoundary(
  config: ConfigData,
  models: readonly ModelChoice[],
  outputStyles: readonly ConfigOutputStyleInfo[],
  onUpdate: (scope: Scope, patch: ConfigRecord) => Promise<void>,
): SettingsBoundary {
  const state = {
    globalConfig: toGlobalConfig(config),
    localSettings: toLocalSettings(config),
    userSettings: toUserSettings(config),
  }
  const persist = (scope: Scope, patch: ConfigRecord) => {
    if (Object.keys(patch).length === 0) return
    void onUpdate(scope, patch).catch(() => undefined)
  }
  return {
    getCurrentProjectConfig: () => ({
      ...config.project,
      hasClaudeMdExternalIncludesApproved:
        config.project.claudeMdExternalIncludesApproved === true,
    }) as ProjectConfig,
    getGlobalConfig: () => state.globalConfig,
    getInitialSettings: () => mergeRecords(state.userSettings, state.localSettings) as SettingsJson,
    getRemoteControlAtStartup: () => state.globalConfig.remoteControlAtStartup ?? false,
    getSettingsForSource: (source) => {
      if (source === "localSettings") return state.localSettings
      if (source === "userSettings") return state.userSettings
      return null
    },
    saveGlobalConfig: (updater) => {
      const previous = state.globalConfig
      const next = updater(previous)
      if (next === previous) return
      state.globalConfig = next
      persist("global", globalConfigPatch(previous, next))
    },
    updateSettingsForSource: (source, patch) => {
      if (source === "localSettings") {
        const previous = state.localSettings
        state.localSettings = mergeRecords(previous, patch) as SettingsJson
        persist("global", localSettingsPatch(previous, state.localSettings))
        return { error: null }
      }
      if (source === "userSettings") {
        const previous = state.userSettings
        state.userSettings = mergeRecords(previous, patch) as SettingsJson
        persist("global", userSettingsPatch(previous, state.userSettings))
      }
      return { error: null }
    },
    modelOptions: modelOptions(models),
    outputStyles: outputStyleOptions(outputStyles),
  }
}

function toGlobalConfig(config: ConfigData) {
  const compaction = recordValue(config.global.compaction)
  return {
    ...DEFAULT_GLOBAL_CONFIG,
    ...config.global,
    autoCompactEnabled: compaction.auto !== false,
    autoUpdates: config.global.autoupdate !== false,
    editorMode: stringValue(config.global.editorMode) ?? "normal",
    fileCheckpointingEnabled: config.global.snapshot !== false,
    verbose: config.global.logLevel === "DEBUG",
  } as unknown as GlobalConfig
}

function toLocalSettings(config: ConfigData) {
  return {
    ...config.project,
    outputStyle: stringValue(config.global.output_style ?? config.global.outputStyle) ?? "default",
  } as unknown as SettingsJson
}

function toUserSettings(config: ConfigData) {
  const mode = stringValue(config.global.permission_mode ?? config.project.permission_mode)
  return {
    ...config.global,
    model: stringValue(config.global.model),
    ...(mode ? { permissions: { defaultMode: mode } } : {}),
  } as unknown as SettingsJson
}

function globalConfigPatch(previous: GlobalConfig, next: GlobalConfig) {
  const patch: ConfigRecord = {}
  if (next.autoCompactEnabled !== previous.autoCompactEnabled) {
    patch.compaction = { auto: next.autoCompactEnabled }
  }
  if (next.fileCheckpointingEnabled !== previous.fileCheckpointingEnabled) {
    patch.snapshot = next.fileCheckpointingEnabled
  }
  if (next.verbose !== previous.verbose) {
    patch.logLevel = next.verbose ? "DEBUG" : "INFO"
  }
  if (next.editorMode !== previous.editorMode) {
    patch.editorMode = next.editorMode
  }
  if (next.autoUpdates !== previous.autoUpdates) {
    patch.autoupdate = next.autoUpdates
  }
  if (next.showRecaps !== previous.showRecaps) patch.showRecaps = next.showRecaps
  if (next.showTurnDuration !== previous.showTurnDuration) patch.showTurnDuration = next.showTurnDuration
  if (next.copyFullResponse !== previous.copyFullResponse) {
    patch.copyFullResponse = next.copyFullResponse
  }
  return patch
}

function localSettingsPatch(previous: SettingsJson, next: SettingsJson) {
  if (next.outputStyle === previous.outputStyle) return {}
  return { output_style: next.outputStyle ?? "default" }
}

function userSettingsPatch(previous: SettingsJson, next: SettingsJson) {
  const patch: ConfigRecord = {}
  if (next.model !== previous.model && typeof next.model === "string") {
    patch.model = next.model
  }
  if (next.permissions?.defaultMode !== previous.permissions?.defaultMode) {
    patch.permission_mode = next.permissions?.defaultMode
  }
  if (next.autoUpdatesChannel !== previous.autoUpdatesChannel) {
    patch.autoupdate = true
  }
  return patch
}

function modelOptions(models: readonly ModelChoice[]): readonly ModelOption[] {
  return [
    {
      value: null,
      label: "Default (recommended)",
      description: "Use the configured Stodex default model",
    },
    ...models.map((model) => ({
      value: `${model.providerID}/${model.modelID}`,
      label: model.model.name,
      description: model.providerName,
      descriptionForModel: `${model.model.name} (${model.providerID}/${model.modelID})`,
    })),
  ]
}

function outputStyleOptions(styles: readonly ConfigOutputStyleInfo[]) {
  return Object.fromEntries([
    ["default", null],
    ...styles.map((style) => [style.name, {
      name: style.name,
      description: style.description,
      prompt: style.prompt,
      source: style.source === "built-in"
        ? "built-in"
        : style.source === "project"
          ? "projectSettings"
          : "userSettings",
      keepCodingInstructions: style.keep_coding_instructions,
    } satisfies OutputStyleConfig] as const),
  ])
}

function mergeRecords<T extends object>(current: T, patch: object): T {
  const next = { ...current } as Record<string, unknown>
  Object.entries(patch).forEach(([key, value]) => {
    if (value === undefined) {
      delete next[key]
      return
    }
    const before = next[key]
    next[key] = isRecord(before) && isRecord(value)
      ? mergeRecords(before, value)
      : value
  })
  return next as T
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function recordValue(value: unknown) {
  return isRecord(value) ? value : {}
}

function stringValue(value: unknown) {
  return typeof value === "string" && value.length > 0 ? value : undefined
}
