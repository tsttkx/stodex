import chalk from "chalk"
import { mkdir, stat } from "node:fs/promises"
import path from "node:path"
import { Box, ListItem, Text, useInput } from "@anthropic/ink"
import React, { use, useEffect, useState } from "react"
import { Select } from "../claude/CustomSelect"
import { useAppActions, useAppState } from "../state"
import { agentMemoryPath } from "./data"
import { openPath } from "./external"

let lastSelectedPath: string | undefined
const OPEN_FOLDER_PREFIX = "__open_folder__"

type Props = {
  onSelect: (path: string) => void
  onCancel: () => void
}

export function MemoryFileSelector({ onSelect, onCancel }: Props) {
  const actions = useAppActions()
  const data = use(actions.getMemoryPanelData())
  const memoryOptions = data.files
    .filter((file) => file.type !== "AutoMem")
    .map((file) => {
      const displayPath = display(file.path, data.paths.home, data.paths.directory)
      const existsLabel = file.exists ? "" : " (new)"
      const label =
        file.type === "User" && file.path === path.join(data.paths.config, "STODEX.md")
          ? "User memory"
          : file.type === "Project" && file.path === path.join(data.paths.directory, "STODEX.md")
            ? "Project memory"
            : file.isNested
              ? `L ${displayPath}${existsLabel}`
              : displayPath
      return { label, value: file.path, description: file.description ?? "" }
    })

  const [autoMemoryOn, setAutoMemoryOn] = useState(data.autoMemoryEnabled)
  const [autoDreamOn, setAutoDreamOn] = useState(data.autoDreamEnabled)
  const [showDreamRow] = useState(data.autoMemoryEnabled)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string>()
  const isDreamRunning = useAppState((state) =>
    state.dreamSessions.some((session) => {
      const metadata = session.metadata?.memoryDream
      return typeof metadata === "object" && metadata !== null && "status" in metadata && metadata.status === "running"
    }),
  )
  const [lastDreamAt, setLastDreamAt] = useState(data.lastDreamAt)
  useEffect(() => {
    if (!showDreamRow) return
    void stat(path.join(data.autoMemoryPath, ".consolidate-lock"))
      .then((value) => setLastDreamAt(value.mtimeMs))
      .catch(() => setLastDreamAt(0))
  }, [data.autoMemoryPath, isDreamRunning, showDreamRow])

  if (autoMemoryOn) {
    memoryOptions.push({
      label: "Open auto-memory folder",
      value: `${OPEN_FOLDER_PREFIX}${data.autoMemoryPath}`,
      description: "",
    })
    for (const agent of data.agents) {
      if (!agent.memory) continue
      memoryOptions.push({
        label: `Open ${chalk.bold(agent.name)} agent memory`,
        value: `${OPEN_FOLDER_PREFIX}${agentMemoryPath({
          paths: data.paths,
          canonicalProjectRoot: data.canonicalProjectRoot,
          name: agent.name,
          scope: agent.memory,
        })}`,
        description: `${agent.memory} scope`,
      })
    }
  }

  const initialPath =
    lastSelectedPath && memoryOptions.some((option) => option.value === lastSelectedPath)
      ? lastSelectedPath
      : (memoryOptions[0]?.value ?? "")
  const dreamStatus = isDreamRunning
    ? "running"
    : lastDreamAt === 0
      ? "never"
      : `last ran ${formatRelativeTimeAgo(lastDreamAt)}`
  const [focusedToggle, setFocusedToggle] = useState<number | null>(null)
  const toggleFocused = focusedToggle !== null
  const lastToggleIndex = showDreamRow ? 1 : 0

  useInput(
    (_input, key, event) => {
      if (!toggleFocused) return
      if (key.escape) {
        event.stopImmediatePropagation()
        onCancel()
        return
      }
      if (key.return) {
        event.stopImmediatePropagation()
        if (saving) return
        setSaving(true)
        setSaveError(undefined)
        void actions
          .updateMemorySettings(
            focusedToggle === 0 ? { autoMemoryEnabled: !autoMemoryOn } : { autoDreamEnabled: !autoDreamOn },
          )
          .then((updated) => {
            setAutoMemoryOn(updated.autoMemoryEnabled)
            setAutoDreamOn(updated.autoDreamEnabled)
          })
          .catch((error: unknown) => setSaveError(error instanceof Error ? error.message : String(error)))
          .finally(() => setSaving(false))
        return
      }
      if (key.downArrow) {
        event.stopImmediatePropagation()
        setFocusedToggle((value) => (value !== null && value < lastToggleIndex ? value + 1 : null))
        return
      }
      if (key.upArrow) {
        event.stopImmediatePropagation()
        setFocusedToggle((value) => (value !== null && value > 0 ? value - 1 : value))
      }
    },
    { isActive: toggleFocused },
  )

  return (
    <Box flexDirection="column" width="100%">
      <Box flexDirection="column" marginBottom={1}>
        <ListItem isFocused={focusedToggle === 0}>
          <Text>Auto-memory: {autoMemoryOn ? "on" : "off"}</Text>
        </ListItem>
        {showDreamRow ? (
          <ListItem isFocused={focusedToggle === 1} styled={false}>
            <Text color={focusedToggle === 1 ? "suggestion" : undefined}>
              Auto-dream: {autoDreamOn ? "on" : "off"}
              {dreamStatus ? <Text dimColor> · {dreamStatus}</Text> : null}
              {!isDreamRunning && autoDreamOn ? <Text dimColor> · /dream to run</Text> : null}
            </Text>
          </ListItem>
        ) : null}
      </Box>
      {saveError ? <Text color="error">{saveError}</Text> : null}
      <Select
        defaultFocusValue={initialPath}
        options={memoryOptions}
        isDisabled={toggleFocused}
        onChange={(value) => {
          if (value.startsWith(OPEN_FOLDER_PREFIX)) {
            const folderPath = value.slice(OPEN_FOLDER_PREFIX.length)
            void mkdir(folderPath, { recursive: true })
              .catch(() => undefined)
              .then(() => openPath(folderPath))
            return
          }
          lastSelectedPath = value
          onSelect(value)
        }}
        onCancel={onCancel}
        onUpFromFirstItem={() => setFocusedToggle(lastToggleIndex)}
      />
    </Box>
  )
}

function display(value: string, home: string, directory: string) {
  if (value === home) return "~"
  if (value.startsWith(home + path.sep)) return `~${path.sep}${path.relative(home, value)}`
  if (value.startsWith(directory + path.sep)) return `.${path.sep}${path.relative(directory, value)}`
  return value
}

function formatRelativeTimeAgo(timestamp: number) {
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000))
  if (seconds < 60) return "just now"
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}
