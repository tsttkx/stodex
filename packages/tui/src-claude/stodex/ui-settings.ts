import React from "react"

export type ReadonlySettings = {
  prefersReducedMotion: boolean
  syntaxHighlightingDisabled: boolean
  spinnerTipsEnabled: boolean
}

const SettingsContext = React.createContext<ReadonlySettings>({
  prefersReducedMotion: false,
  syntaxHighlightingDisabled: false,
  spinnerTipsEnabled: true,
})

export function UiSettingsProvider({
  children,
  value,
}: {
  children: React.ReactNode
  value?: Partial<ReadonlySettings>
}) {
  return React.createElement(
    SettingsContext.Provider,
    {
      value: {
        prefersReducedMotion: value?.prefersReducedMotion ?? false,
        syntaxHighlightingDisabled: value?.syntaxHighlightingDisabled ?? false,
        spinnerTipsEnabled: value?.spinnerTipsEnabled ?? true,
      },
    },
    children,
  )
}

export function useSettings() {
  return React.useContext(SettingsContext)
}
