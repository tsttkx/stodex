import React from 'react'
import {
  getCurrentProjectConfig,
  getGlobalConfig,
  getRemoteControlAtStartup,
  saveGlobalConfig,
} from '../utils/config.js'
import type { ModelOption } from '../utils/model/modelOptions.js'
import {
  getInitialSettings,
  getSettingsForSource,
  updateSettingsForSource,
} from '../utils/settings/settings.js'
import type { OutputStyleConfig } from '../constants/outputStyles.js'

export type SettingsBoundary = {
  getCurrentProjectConfig: typeof getCurrentProjectConfig
  getGlobalConfig: typeof getGlobalConfig
  getInitialSettings: typeof getInitialSettings
  getRemoteControlAtStartup: typeof getRemoteControlAtStartup
  getSettingsForSource: typeof getSettingsForSource
  saveGlobalConfig: typeof saveGlobalConfig
  updateSettingsForSource: typeof updateSettingsForSource
  modelOptions?: readonly ModelOption[]
  outputStyles?: Record<string, OutputStyleConfig | null>
}

const claudeSettingsBoundary: SettingsBoundary = {
  getCurrentProjectConfig,
  getGlobalConfig,
  getInitialSettings,
  getRemoteControlAtStartup,
  getSettingsForSource,
  saveGlobalConfig,
  updateSettingsForSource,
}

const SettingsBoundaryContext = React.createContext(claudeSettingsBoundary)

export function SettingsBoundaryProvider({
  children,
  value,
}: {
  children: React.ReactNode
  value: SettingsBoundary
}) {
  return (
    <SettingsBoundaryContext.Provider value={value}>
      {children}
    </SettingsBoundaryContext.Provider>
  )
}

export function useSettingsBoundary() {
  return React.useContext(SettingsBoundaryContext)
}
