import { Box, useTerminalViewport } from "@anthropic/ink"
import React, { useRef } from "react"

export function OffscreenFreeze({ children }: { children: React.ReactNode }) {
  "use no memo"
  const [ref, { isVisible }] = useTerminalViewport()
  const cached = useRef(children)
  if (isVisible) cached.current = children
  return <Box ref={ref}>{cached.current}</Box>
}
