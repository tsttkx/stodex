import { Box, Divider, Text, useIsInsideModal, useKeybindings, useTerminalSize } from "@anthropic/ink"
import { randomUUID } from "node:crypto"
import React, { useCallback, useMemo, useState } from "react"
import type { MessageBundle } from "./state"
import { Select } from "./claude/CustomSelect/select"
import { selectableUserMessage, userTextOf } from "./message-actions"

type RestoreOption = "conversation" | "nevermind"

type Props = {
  messages: readonly MessageBundle[]
  onPreRestore: () => void
  onRestoreMessage: (message: MessageBundle) => Promise<void>
  onClose: () => void
  preselectedMessage?: MessageBundle
}

const MAX_VISIBLE_MESSAGES = 7

export function MessageSelector({ messages, onPreRestore, onRestoreMessage, onClose, preselectedMessage }: Props) {
  const insideModal = useIsInsideModal()
  const currentID = useMemo(randomUUID, [])
  const messageOptions = useMemo(
    () => [
      ...messages.filter(selectableUserMessage),
      { id: currentID, current: true as const },
    ],
    [currentID, messages],
  )
  const [selectedIndex, setSelectedIndex] = useState(messageOptions.length - 1)
  const [messageToRestore, setMessageToRestore] = useState<MessageBundle | undefined>(preselectedMessage)
  const [isRestoring, setIsRestoring] = useState(false)
  const [error, setError] = useState<string>()
  const hasMessagesToSelect = messageOptions.length > 1
  const firstVisibleIndex = Math.max(
    0,
    Math.min(selectedIndex - Math.floor(MAX_VISIBLE_MESSAGES / 2), messageOptions.length - MAX_VISIBLE_MESSAGES),
  )

  const handleEscape = useCallback(() => {
    if (messageToRestore && !preselectedMessage) {
      setMessageToRestore(undefined)
      return
    }
    onClose()
  }, [messageToRestore, onClose, preselectedMessage])
  const restore = useCallback(async (message: MessageBundle) => {
    onPreRestore()
    setIsRestoring(true)
    setError(undefined)
    await onRestoreMessage(message).then(onClose).catch((reason) => {
      setIsRestoring(false)
      setError(`Failed to restore the conversation:\n${String(reason)}`)
    })
  }, [onClose, onPreRestore, onRestoreMessage])
  const handleSelectCurrent = useCallback(() => {
    const selected = messageOptions[selectedIndex]
    if (!selected) return
    if ("current" in selected) {
      onClose()
      return
    }
    void restore(selected)
  }, [messageOptions, onClose, restore, selectedIndex])

  useKeybindings(
    { "confirm:no": handleEscape },
    { context: "Confirmation", isActive: !isRestoring },
  )
  useKeybindings(
    {
      "messageSelector:up": () => setSelectedIndex((current) => Math.max(0, current - 1)),
      "messageSelector:down": () => setSelectedIndex((current) => Math.min(messageOptions.length - 1, current + 1)),
      "messageSelector:top": () => setSelectedIndex(0),
      "messageSelector:bottom": () => setSelectedIndex(messageOptions.length - 1),
      "messageSelector:select": handleSelectCurrent,
    },
    { context: "MessageSelector", isActive: !isRestoring && !error && !messageToRestore && hasMessagesToSelect },
  )

  return (
    <Box flexDirection="column" width="100%">
      {!insideModal && <Divider color="suggestion" />}
      <Box flexDirection="column" marginX={1} gap={1}>
        <Text bold color="suggestion">Rewind</Text>
        {error ? <Text color="error">Error: {error}</Text> : null}
        {!hasMessagesToSelect ? <Text>Nothing to rewind to yet.</Text> : null}
        {!error && messageToRestore && hasMessagesToSelect ? (
          <>
            <Text>Confirm you want to restore the conversation to the point before you sent this message:</Text>
            <Box
              flexDirection="column"
              paddingLeft={1}
              borderStyle="single"
              borderRight={false}
              borderTop={false}
              borderBottom={false}
              borderLeft
              borderLeftDimColor
            >
              <UserMessageOption message={messageToRestore} color="text" />
            </Box>
            <Text dimColor>The conversation will be restored in this session.</Text>
            <Text dimColor>The code will be unchanged.</Text>
            {isRestoring ? (
              <Text>Rewinding…</Text>
            ) : (
              <Select
                options={[
                  { value: "conversation" as const, label: "Restore conversation" },
                  { value: "nevermind" as const, label: "Never mind" },
                ]}
                defaultFocusValue="conversation"
                onChange={(value) => {
                  if ((value as RestoreOption) === "nevermind") {
                    if (preselectedMessage) onClose()
                    else setMessageToRestore(undefined)
                    return
                  }
                  void restore(messageToRestore)
                }}
                onCancel={handleEscape}
              />
            )}
          </>
        ) : null}
        {!error && !messageToRestore && hasMessagesToSelect ? (
          <>
            <Text>Restore the conversation to the point before…</Text>
            <Box width="100%" flexDirection="column">
              {messageOptions.slice(firstVisibleIndex, firstVisibleIndex + MAX_VISIBLE_MESSAGES).map((message, visibleIndex) => {
                const index = firstVisibleIndex + visibleIndex
                const selected = index === selectedIndex
                return (
                  <Box key={"current" in message ? message.id : message.info.id} height={2} overflow="hidden" width="100%" flexDirection="row">
                    <Box width={2} minWidth={2}>
                      <Text color={selected ? "permission" : undefined} bold={selected}>
                        {selected ? "❯ " : "  "}
                      </Text>
                    </Box>
                    <Box flexDirection="column" flexShrink={1} height={1} overflow="hidden">
                      {"current" in message ? (
                        <Text italic color={selected ? "suggestion" : undefined}>(current)</Text>
                      ) : (
                        <UserMessageOption message={message} color={selected ? "suggestion" : undefined} paddingRight={10} />
                      )}
                    </Box>
                  </Box>
                )
              })}
            </Box>
          </>
        ) : null}
        {!messageToRestore ? (
          <Text dimColor italic>{!error && hasMessagesToSelect ? "Enter to continue · " : ""}Esc to exit</Text>
        ) : null}
      </Box>
    </Box>
  )
}

function UserMessageOption({
  message,
  color,
  paddingRight,
}: {
  message: MessageBundle
  color?: "text" | "suggestion"
  paddingRight?: number
}) {
  const { columns } = useTerminalSize()
  const text = userTextOf(message).trim()
  if (!text) return <Text italic color={color}>((empty message))</Text>
  const display = text.startsWith("!") ? text : text.replace(/\s+/g, " ")
  return (
    <Text color={color}>
      {paddingRight && display.length > columns - paddingRight
        ? `${display.slice(0, Math.max(1, columns - paddingRight - 1))}…`
        : display.slice(0, 500).split("\n").slice(0, 4).join("\n")}
    </Text>
  )
}
