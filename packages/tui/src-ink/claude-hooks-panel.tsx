import path from "node:path"
import React, { useEffect, useState } from "react"
import { HooksConfigMenu } from "../src-claude/components/hooks/HooksConfigMenu"
import { presentationTools } from "../src-claude/stodex/presentation-tools"
import { installSettingsRuntimeBoundary } from "../src-claude/stodex/settings-runtime-boundary"
import type { SettingsRuntimeBoundary } from "../src-claude/stodex/settings-runtime-boundary"
import type { SettingsJson } from "../src-claude/utils/settings/types"
import type { ConfigData } from "./claude-config-panel"

export function ClaudeHooksPanel({
  config,
  configDirectory,
  directory,
  onDone,
}: {
  config: ConfigData
  configDirectory: string
  directory: string
  onDone: (result?: string) => void
}) {
  const [uninstallBoundary] = useState(() =>
    installSettingsRuntimeBoundary(createHooksSettingsBoundary(config, directory, configDirectory)),
  )
  useEffect(() => uninstallBoundary, [uninstallBoundary])

  return (
    <HooksConfigMenu
      toolNames={presentationTools.map((tool) => tool.name)}
      onExit={onDone}
    />
  )
}

export function createHooksSettingsBoundary(
  config: ConfigData,
  directory = process.cwd(),
  configDirectory = path.join(directory, ".config", "stodex"),
): SettingsRuntimeBoundary {
  const global = config.global as SettingsJson
  const effective = config.project as SettingsJson
  const hooks = splitEffectiveHooks(global.hooks, effective.hooks)
  const userSettings = {
    ...global,
    ...(Object.keys(hooks.user).length > 0 ? { hooks: hooks.user } : { hooks: undefined }),
  } as SettingsJson
  const localSettings = Object.keys(hooks.local).length > 0
    ? ({ hooks: hooks.local } as SettingsJson)
    : null

  return {
    getInitialSettings: () => effective,
    getSettingsFilePathForSource: (source) => {
      if (source === "userSettings") return path.join(configDirectory, "stodex.json")
      if (source === "projectSettings") return path.join(directory, "stodex.json")
      if (source === "localSettings") return path.join(directory, ".stodex", "stodex.json")
      return undefined
    },
    getSettingsForSource: (source) => {
      if (source === "userSettings") return userSettings
      if (source === "localSettings") return localSettings
      return null
    },
    getSettingsSourceDescription: (source) => {
      if (source === "userSettings") return "User settings (~/.config/stodex/stodex.json)"
      if (source === "projectSettings") return "Project settings (stodex.json)"
      if (source === "localSettings") return "Local settings (.stodex/stodex.json)"
      return undefined
    },
  }
}

function splitEffectiveHooks(globalValue: unknown, effectiveValue: unknown) {
  const global = recordValue(globalValue)
  const effective = recordValue(effectiveValue)
  const user: Record<string, unknown> = {}
  const local: Record<string, unknown> = {}

  new Set([...Object.keys(global), ...Object.keys(effective)]).forEach((event) => {
    const globalMatchers = arrayValue(global[event])
    const effectiveMatchers = arrayValue(effective[event])
    if (sameValue(globalMatchers, effectiveMatchers)) {
      if (globalMatchers.length > 0) user[event] = globalMatchers
      return
    }
    if (
      globalMatchers.length <= effectiveMatchers.length &&
      globalMatchers.every((matcher, index) => sameValue(matcher, effectiveMatchers[index]))
    ) {
      if (globalMatchers.length > 0) user[event] = globalMatchers
      const added = effectiveMatchers.slice(globalMatchers.length)
      if (added.length > 0) local[event] = added
      return
    }
    if (effectiveMatchers.length > 0) local[event] = effectiveMatchers
  })

  return { user, local }
}

function sameValue(left: unknown, right: unknown) {
  return JSON.stringify(left) === JSON.stringify(right)
}

function arrayValue(value: unknown) {
  return Array.isArray(value) ? value : []
}

function recordValue(value: unknown) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}
