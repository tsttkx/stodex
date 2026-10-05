import { Box, Byline, KeyboardShortcutHint, Pane, Text } from "@anthropic/ink"
import React, { useEffect, useRef } from "react"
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
  const active = useRef(true)
  const pending = useRef(false)
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  const finish = (message: string) => {
    if (!active.current) return
    active.current = false
    onDone(message)
  }
  const options: OptionWithDescription<CopySelection>[] = [
    { value: "full" as const, label: "Full response", description: claudeCopyDescription(text) },
    ...blocks.map((block, index) => ({
      value: index,
      label: truncateClaudeCopyLine(block.code, 60),
      description:
        [block.lang, claudeCopyLineCount(block.code) > 1 ? `${claudeCopyLineCount(block.code)} lines` : undefined]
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
          if (pending.current || !active.current) return
          const selected = content(focused.current)
          if (!selected) return
          pending.current = true
          void writeClaudeCopyFile(selected.text, selected.filename)
            .then((filePath) => finish(`Written to ${filePath}`))
            .catch((error) => finish(`Failed to write file: ${error instanceof Error ? error.message : error}`))
        }}
      >
        <Text dimColor>Select content to copy:</Text>
        <Select
          options={options}
          hideIndexes={false}
          onFocus={(value) => {
            focused.current = value
          }}
          onChange={(value) => {
            if (pending.current || !active.current) return
            const selected = content(value)
            if (!selected) return
            pending.current = true
            void (value === "always" ? onSavePreference() : Promise.resolve())
              .then(() => (active.current ? copyClaudeContent(selected.text, selected.filename) : undefined))
              .then((result) =>
                result === undefined
                  ? undefined
                  : finish(
                      value === "always"
                        ? `${result}\nPreference saved. Use /config to change copyFullResponse`
                        : result,
                    ),
              )
              .catch((error) => finish(`Failed to copy: ${error instanceof Error ? error.message : error}`))
          }}
          onCancel={() => finish("Copy cancelled")}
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
