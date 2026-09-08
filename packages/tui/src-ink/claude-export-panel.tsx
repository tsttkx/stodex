import { Box, Byline, Dialog, KeyboardShortcutHint, Text, setClipboard, useInput, useTerminalSize } from "@anthropic/ink"
import React, { useState } from "react"
import type { ClaudeExportData } from "./claude-export"
import { exportPathForDirectory } from "./claude-export"
import TextInput from "./claude/TextInput"
import { Select } from "./claude/CustomSelect"

export function ClaudeExportPanel({ data, directory, onDone }: { data: ClaudeExportData; directory: string; onDone: (message: string) => void }) {
  const [filename, setFilename] = useState(data.defaultFilename)
  const [cursor, setCursor] = useState(data.defaultFilename.length)
  const [fileMode, setFileMode] = useState(false)
  const { columns } = useTerminalSize()

  useInput((_input, key, event) => {
    if (!fileMode || !key.escape) return
    event.stopImmediatePropagation()
    setFileMode(false)
  })

  return (
    <Dialog
      title="Export Conversation"
      subtitle="Select export method:"
      color="permission"
      onCancel={() => onDone("Export cancelled")}
      isCancelActive={!fileMode}
      inputGuide={() => fileMode ? (
        <Byline>
          <KeyboardShortcutHint shortcut="Enter" action="save" />
          <KeyboardShortcutHint shortcut="Esc" action="go back" />
        </Byline>
      ) : <KeyboardShortcutHint shortcut="Esc" action="cancel" />}
    >
      {!fileMode ? (
        <Select
          options={[
            { value: "clipboard", label: "Copy to clipboard", description: "Copy the conversation to your system clipboard" },
            { value: "file", label: "Save to file", description: "Save the conversation to a file in the current directory" },
          ]}
          onChange={(value) => {
            if (value === "file") {
              setFileMode(true)
              return
            }
            void setClipboard(data.content).then((raw) => {
              if (raw) process.stdout.write(raw)
              onDone("Conversation copied to clipboard")
            })
          }}
          onCancel={() => onDone("Export cancelled")}
        />
      ) : (
        <Box flexDirection="column">
          <Text>Enter filename:</Text>
          <Box flexDirection="row" gap={1} marginTop={1}>
            <Text>&gt;</Text>
            <TextInput
              value={filename}
              onChange={setFilename}
              onSubmit={() => {
                const finalPath = exportPathForDirectory(directory, filename)
                void Bun.write(finalPath, data.content)
                  .then(() => onDone(`Conversation exported to: ${finalPath}`))
                  .catch((error) => onDone(`Failed to export conversation: ${error instanceof Error ? error.message : "Unknown error"}`))
              }}
              focus
              showCursor
              columns={columns}
              cursorOffset={cursor}
              onChangeCursorOffset={setCursor}
            />
          </Box>
        </Box>
      )}
    </Dialog>
  )
}
