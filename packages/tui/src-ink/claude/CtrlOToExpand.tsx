import { KeyboardShortcutHint, Text, useOptionalKeybindingContext } from "@anthropic/ink"
import React from "react"
import { InVirtualListContext } from "../message-actions"

const SubAgentContext = React.createContext(false)

export function SubAgentProvider({ children }: { children: React.ReactNode }) {
  return <SubAgentContext.Provider value>{children}</SubAgentContext.Provider>
}

export function CtrlOToExpand() {
  const isInSubAgent = React.useContext(SubAgentContext)
  const inVirtualList = React.useContext(InVirtualListContext)
  const keybindings = useOptionalKeybindingContext()
  if (isInSubAgent || inVirtualList) return null
  return (
    <Text dimColor>
      <KeyboardShortcutHint
        shortcut={keybindings?.getDisplayText("app:toggleTranscript", "Global") ?? "ctrl+o"}
        action="expand"
        parens
      />
    </Text>
  )
}

export function ctrlOToExpand() {
  return "(ctrl+o to expand)"
}
