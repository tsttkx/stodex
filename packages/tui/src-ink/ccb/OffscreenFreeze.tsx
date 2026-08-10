import { Box, useTerminalViewport } from "@anthropic/ink"
import React, { useRef } from "react"

type Props = {
  children: React.ReactNode
}

/** CCB scrollback behavior: offscreen rows keep their last rendered element. */
export function OffscreenFreeze({ children }: Props): React.ReactNode {
  "use no memo"
  const [ref, { isVisible }] = useTerminalViewport()
  const cached = useRef(children)
  if (isVisible) cached.current = children
  return <Box ref={ref}>{cached.current}</Box>
}
