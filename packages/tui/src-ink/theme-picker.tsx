import { useTheme } from "@anthropic/ink"
import type { ThemeSetting } from "@anthropic/ink"
import React from "react"
import { ThemePicker as ClaudeThemePicker } from "../src-claude/components/ThemePicker"
import { Pane } from "../src-claude/components/design-system/Pane"

type Props = {
  onDone: (result?: string) => void
  onSyntaxHighlightingChange?: (disabled: boolean) => void
}

export function ThemePicker({ onDone, onSyntaxHighlightingChange }: Props) {
  const [, setTheme] = useTheme()
  return (
    <Pane color="permission">
      <ClaudeThemePicker
        onThemeSelect={(setting: ThemeSetting) => {
          setTheme(setting)
          onDone(`Theme set to ${setting}`)
        }}
        onCancel={() => onDone("Theme picker dismissed")}
        onSyntaxHighlightingChange={(disabled: boolean) => onSyntaxHighlightingChange?.(disabled)}
        skipExitHandling
      />
    </Pane>
  )
}
