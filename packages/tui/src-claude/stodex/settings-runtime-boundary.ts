import type { SettingSource } from '../utils/settings/constants.js'
import type { SettingsJson } from '../utils/settings/types.js'

export type SettingsRuntimeBoundary = {
  getInitialSettings: () => SettingsJson
  getSettingsFilePathForSource: (source: SettingSource) => string | undefined
  getSettingsForSource: (source: SettingSource) => SettingsJson | null
  getSettingsSourceDescription: (source: string) => string | undefined
}

let current: SettingsRuntimeBoundary | undefined

export function installSettingsRuntimeBoundary(value: SettingsRuntimeBoundary) {
  const previous = current
  current = value
  return () => {
    if (current === value) current = previous
  }
}

export function getSettingsRuntimeBoundary() {
  return current
}
