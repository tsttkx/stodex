import { Box, ScrollBox, Text, useTerminalSize } from "@anthropic/ink"
import type { KeyboardEvent, ScrollBoxHandle } from "@anthropic/ink"
import { useEffect, useRef, useState } from "react"
import { Markdown } from "./markdown"

const frames = ["·", "✢", "✱", "✶", "✻", "✽", "✻", "✶", "✱", "✢"]
const CHROME_ROWS = 5
const OUTER_CHROME_ROWS = 6
const SCROLL_LINES = 3

export function ClaudeBtwPanel({
  question,
  ask,
  onDone,
}: {
  question: string
  ask: (question: string, signal?: AbortSignal) => Promise<string | null>
  onDone: () => void
}) {
  const { rows } = useTerminalSize()
  const [response, setResponse] = useState<string>()
  const [error, setError] = useState<string>()
  const [frame, setFrame] = useState(0)
  const scrollRef = useRef<ScrollBoxHandle>(null)

  useEffect(() => {
    if (response || error) return
    const interval = setInterval(() => setFrame((current) => current + 1), 80)
    return () => clearInterval(interval)
  }, [error, response])

  useEffect(() => {
    const controller = new AbortController()
    void ask(question, controller.signal).then((value) => {
      if (controller.signal.aborted) return
      if (value) {
        setResponse(value)
        return
      }
      setError("No response received")
    }).catch((reason) => {
      if (controller.signal.aborted) return
      setError(reason instanceof Error ? reason.message : String(reason))
    })
    return () => controller.abort()
  }, [ask, question])

  const handleKeyDown = (event: KeyboardEvent) => {
    if (
      event.key === "escape" ||
      event.key === "return" ||
      event.key === " " ||
      (event.ctrl && (event.key === "c" || event.key === "d"))
    ) {
      event.preventDefault()
      onDone()
      return
    }
    if (event.key === "up" || (event.ctrl && event.key === "p")) {
      event.preventDefault()
      scrollRef.current?.scrollBy(-SCROLL_LINES)
      return
    }
    if (event.key === "down" || (event.ctrl && event.key === "n")) {
      event.preventDefault()
      scrollRef.current?.scrollBy(SCROLL_LINES)
    }
  }

  const maxContentHeight = Math.max(5, rows - CHROME_ROWS - OUTER_CHROME_ROWS)

  return (
    <Box flexDirection="column" paddingLeft={2} marginTop={1} tabIndex={0} autoFocus onKeyDown={handleKeyDown}>
      <Box>
        <Text color="warning" bold>/btw </Text>
        <Text dimColor>{question}</Text>
      </Box>
      <Box marginTop={1} marginLeft={2} maxHeight={maxContentHeight}>
        <ScrollBox ref={scrollRef} flexDirection="column" flexGrow={1}>
          {error ? <Text color="error">{error}</Text> : response ? <Markdown>{response}</Markdown> : (
            <Box>
              <Text color="warning">{frames[frame % frames.length]} </Text>
              <Text color="warning">Answering...</Text>
            </Box>
          )}
        </ScrollBox>
      </Box>
      {response || error ? (
        <Box marginTop={1}>
          <Text dimColor>↑/↓ to scroll · Space, Enter, or Escape to dismiss</Text>
        </Box>
      ) : null}
    </Box>
  )
}
