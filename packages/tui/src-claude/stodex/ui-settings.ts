import React from 'react'

export type ReadonlySettings = {
  prefersReducedMotion: boolean
  syntaxHighlightingDisabled: boolean
}

const SettingsContext = React.createContext<ReadonlySettings>({
  prefersReducedMotion: false,
  syntaxHighlightingDisabled: false,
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
        syntaxHighlightingDisabled:
          value?.syntaxHighlightingDisabled ?? false,
      },
    },
    children,
  )
}

export function useSettings() {
  return React.useContext(SettingsContext)
}
