import { Box, Dialog, Text, useInput } from "@anthropic/ink"
import { useMemo, useState } from "react"
import type { MessageBundle } from "./state"

type Props = {
  messages: readonly MessageBundle[]
  onRewind: (messageID: string) => Promise<void>
  onDone: () => void
}

export function ClaudeRewindPanel({ messages, onRewind, onDone }: Props) {
  const options = useMemo(() => selectableRewindMessages(messages), [messages])
  const [selected, setSelected] = useState(Math.max(0, options.length - 1))
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  useInput((input, key) => {
    if (busy) return
    if (key.escape) {
      if (confirming) setConfirming(false)
      else onDone()
      return
    }
    if (confirming) {
      if (key.return) {
        const option = options[selected]
        if (!option) return
        setBusy(true)
        setError(undefined)
        void onRewind(option.id).then(onDone).catch((reason) => {
          setBusy(false)
          setError(String(reason))
        })
      }
      return
    }
    if (key.upArrow || key.downArrow) {
      setSelected((current) => key.upArrow ? Math.max(0, current - 1) : Math.min(Math.max(0, options.length - 1), current + 1))
      return
    }
    if (key.return && options[selected]) setConfirming(true)
  })

  if (confirming) {
    const option = options[selected]
    return (
      <Dialog title="Rewind" onCancel={() => setConfirming(false)} hideInputGuide>
        <Box flexDirection="column" gap={1}>
          <Text>Restore the conversation to the point before this message?</Text>
          <Text color="suggestion">{option?.preview ?? "(message unavailable)"}</Text>
          {error ? <Text color="error">Failed to rewind: {error}</Text> : null}
          {busy ? <Text dimColor>Rewinding…</Text> : <Text dimColor>Enter confirm · Esc back</Text>}
        </Box>
      </Dialog>
    )
  }

  return (
    <Dialog title="Rewind" subtitle={options.length === 0 ? "No user messages" : "Restore conversation to the point before…"} onCancel={onDone} hideInputGuide>
      <Box flexDirection="column">
        {options.length === 0 ? <Text dimColor>Nothing to rewind to yet.</Text> : options.map((option, index) => (
          <Text key={option.id} color={index === selected ? "suggestion" : undefined}>
            {index === selected ? "❯ " : "  "}{new Date(option.created).toLocaleString()} · {option.preview}
          </Text>
        ))}
        <Text dimColor>↑/↓ select · Enter view · Esc close</Text>
      </Box>
    </Dialog>
  )
}

export function selectableRewindMessages(messages: readonly MessageBundle[]) {
  return messages
    .filter((message) => message.info.role === "user")
    .filter((message) => message.parts.some((part) => part.type === "text" && part.text.trim()))
    .map((message) => ({
      id: message.info.id,
      preview: message.parts.filter((part) => part.type === "text").map((part) => part.text).join(" ").replace(/\s+/g, " ").trim().slice(0, 100),
      created: message.info.time.created,
    }))
}
