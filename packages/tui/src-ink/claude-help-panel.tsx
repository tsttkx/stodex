import { Box, Link, Pane, Tab, Tabs, Text, useKeybindings, useTerminalSize } from "@anthropic/ink"
import React from "react"
import { Commands } from "../src-claude/components/HelpV2/Commands"
import { General } from "../src-claude/components/HelpV2/General"
import { useIsInsideModal } from "../src-claude/context/modalContext"
import type { StodexCommand } from "./ccb-bridge"

export function ClaudeHelpPanel({
  commands,
  version,
  onDone,
}: {
  commands: StodexCommand[]
  version?: string
  onDone: () => void
}) {
  const { rows, columns } = useTerminalSize()
  const maxHeight = Math.floor(rows / 2)
  const insideModal = useIsInsideModal()
  const close = () => onDone()
  useKeybindings({ "help:dismiss": close }, { context: "Help" })

  const builtinCommands = commands.filter((command) =>
    !command.isHidden && (command.type !== "prompt" || command.source === "builtin"),
  )
  const customCommands = commands.filter((command) =>
    !command.isHidden && command.type === "prompt" && command.source !== "builtin",
  )

  return (
    <Box flexDirection="column" height={insideModal ? undefined : maxHeight}>
      <Pane color="professionalBlue">
        <Tabs title={`Stodex${version ? ` v${version}` : ""}`} color="professionalBlue" defaultTab="general">
          <Tab title="general">
            <General />
          </Tab>
          <Tab title="commands">
            <Commands
              commands={builtinCommands}
              maxHeight={maxHeight}
              columns={columns}
              title="Browse default commands:"
              onCancel={close}
            />
          </Tab>
          <Tab title="custom-commands">
            <Commands
              commands={customCommands}
              maxHeight={maxHeight}
              columns={columns}
              title="Browse custom commands:"
              emptyMessage="No custom commands found"
              onCancel={close}
            />
          </Tab>
        </Tabs>
        <Box marginTop={1}>
          <Text>
            For more help: <Link url="https://code.claude.com/docs/en/overview" />
          </Text>
        </Box>
        <Box marginTop={1}>
          <Text dimColor italic>esc to cancel</Text>
        </Box>
      </Pane>
    </Box>
  )
}
