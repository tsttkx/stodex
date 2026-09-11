import { useTerminalTitle } from "@anthropic/ink"
import { memo, useEffect, useState } from "react"

// Keep the 960 ms cadence when blurred: other terminal tabs still show this title.
// The glyphs follow the requested Windows Terminal screenshots; the local
// Claude source uses braille frames and has no waiting title prefix.
const TITLE_ANIMATION_FRAMES = ["◐", "◓", "◑", "◒"]
const TITLE_STATIC_PREFIX = "✳"
const TITLE_ANIMATION_INTERVAL_MS = 960

export const AnimatedTerminalTitle = memo(function AnimatedTerminalTitle({
  title,
  busy,
  waiting,
  disabled,
}: {
  title: string
  busy: boolean
  waiting: boolean
  disabled: boolean
}) {
  const [frame, setFrame] = useState(0)
  const isAnimating = busy && !waiting
  useEffect(() => {
    if (disabled || !isAnimating) return
    const interval = setInterval(
      () => setFrame(frame => (frame + 1) % TITLE_ANIMATION_FRAMES.length),
      TITLE_ANIMATION_INTERVAL_MS,
    )
    return () => clearInterval(interval)
  }, [disabled, isAnimating])
  const prefix = waiting ? "?" : isAnimating ? TITLE_ANIMATION_FRAMES[frame] : TITLE_STATIC_PREFIX
  useTerminalTitle(disabled ? null : `${prefix} ${title}`)
  return null
})
