import React from 'react'

// Claude's presentation components only need these two UI contexts. Keeping
// them at the Stodex boundary avoids importing Claude's analytics-backed
// message action controller while preserving the original component behavior.
export const MessageActionsSelectedContext = React.createContext(false)
export const InVirtualListContext = React.createContext(false)

export function useSelectedMessageBg():
  | 'messageActionsBackground'
  | undefined {
  return React.useContext(MessageActionsSelectedContext)
    ? 'messageActionsBackground'
    : undefined
}
