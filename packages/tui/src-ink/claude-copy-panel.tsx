import { Box, Byline, KeyboardShortcutHint, Pane, Text } from "@anthropic/ink"
import React, { useRef } from "react"
import {
  claudeCopyDescription,
  claudeCopyFileExtension,
  claudeCopyLineCount,
  claudeCopyResponseFilename,
  copyClaudeContent,
  extractClaudeCodeBlocks,
  truncateClaudeCopyLine,
  writeClaudeCopyFile,
} from "./claude-copy"
import { Select, type OptionWithDescription } from "./claude/CustomSelect"

type CopySelection = number | "full" | "always"

export function ClaudeCopyPanel({
  text,
  onSavePreference,
  onDone,
}: {
  text: string
  onSavePreference: () => Promise<void>
  onDone: (message: string) => void
}) {
  const blocks = extractClaudeCodeBlocks(text)
  const focused = useRef<CopySelection>("full")
  const options: OptionWithDescription<CopySelection>[] = [
    { value: "full" as const, label: "Full response", description: claudeCopyDescription(text) },
    ...blocks.map((block, index) => ({
      value: index,
      label: truncateClaudeCopyLine(block.code, 60),
      description: [block.lang, claudeCopyLineCount(block.code) > 1 ? `${claudeCopyLineCount(block.code)} lines` : undefined]
        .filter(Boolean)
        .join(", ") || undefined,
    })),
    {
      value: "always" as const,
      label: "Always copy full response",
      description: "Skip this picker in the future (revert via /config)",
    },
  ]
  const content = (selection: CopySelection) => {
    if (selection === "full" || selection === "always") return { text, filename: claudeCopyResponseFilename }
    const block = blocks[selection]
    return block ? { text: block.code, filename: `copy${claudeCopyFileExtension(block.lang)}` } : undefined
  }

  return (
    <Pane>
      <Box
        flexDirection="column"
        gap={1}
        tabIndex={0}
        autoFocus
        onKeyDown={(event) => {
          if (event.key !== "w") return
          event.preventDefault()
          const selected = content(focused.current)
          if (!selected) return
          void writeClaudeCopyFile(selected.text, selected.filename)
            .then((filePath) => onDone(`Written to ${filePath}`))
            .catch((error) => onDone(`Failed to write file: ${error instanceof Error ? error.message : error}`))
        }}
      >
        <Text dimColor>Select content to copy:</Text>
        <Select
          options={options}
          hideIndexes={false}
          onFocus={(value) => { focused.current = value }}
          onChange={(value) => {
            const selected = content(value)
            if (!selected) return
            void (value === "always" ? onSavePreference() : Promise.resolve())
              .then(() => copyClaudeContent(selected.text, selected.filename))
              .then((result) => onDone(value === "always"
                ? `${result}\nPreference saved. Use /config to change copyFullResponse`
                : result))
          }}
          onCancel={() => onDone("Copy cancelled")}
        />
        <Text dimColor>
          <Byline>
            <KeyboardShortcutHint shortcut="enter" action="copy" />
            <KeyboardShortcutHint shortcut="w" action="write to file" />
            <KeyboardShortcutHint shortcut="esc" action="cancel" />
          </Byline>
        </Text>
      </Box>
    </Pane>
  )
}
