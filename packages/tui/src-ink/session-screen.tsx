import { AlternateScreen } from "@anthropic/ink"
import React, { createContext, useContext } from "react"

const SessionScreenContext = createContext(false)

// The terminal buffer belongs to the root, not to a replaceable session.
export function SessionScreen(props: React.ComponentProps<typeof AlternateScreen>) {
  const active = useContext(SessionScreenContext)
  if (active) return props.children
  return <SessionScreenContext.Provider value={true}><AlternateScreen {...props} /></SessionScreenContext.Provider>
}
