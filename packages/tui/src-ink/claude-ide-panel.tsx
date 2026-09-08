import { Box, Dialog, Text } from "@anthropic/ink"
import { useEffect, useMemo, useRef, useState } from "react"
import {
  detectIDEs,
  formatWorkspaceFolders,
  openProjectInIde,
  type DetectedIDEInfo,
} from "./claude-ide"
import { SelectList } from "./select-list"
import { useAppActions, useAppState } from "./state"

const IDE_CONNECTION_TIMEOUT_MS = 35_000

export function ClaudeIdePanel({
  directory,
  configDirectory,
  mode,
  onDone,
}: {
  directory: string
  configDirectory: string
  mode: "connect" | "open"
  onDone: (message?: string) => void
}) {
  const actions = useAppActions()
  const sessionID = useAppState((state) => state.sessionID)
  const currentIDE = useAppState((state) => state.sessionID ? state.ideConnections[state.sessionID] : undefined)
  const [detectedIDEs, setDetectedIDEs] = useState<DetectedIDEInfo[]>()
  const [connectingIDE, setConnectingIDE] = useState<DetectedIDEInfo>()
  const completed = useRef(false)
  const availableIDEs = useMemo(() => detectedIDEs?.filter((ide) => ide.isValid) ?? [], [detectedIDEs])
  const unavailableIDEs = useMemo(() => detectedIDEs?.filter((ide) => !ide.isValid) ?? [], [detectedIDEs])

  useEffect(() => {
    let active = true
    void detectIDEs(true, { configHome: configDirectory, cwd: directory }).then((ides) => {
      if (active) setDetectedIDEs(ides)
    })
    return () => {
      active = false
    }
  }, [configDirectory, directory])

  useEffect(() => {
    if (mode !== "open" || !detectedIDEs || availableIDEs.length !== 0 || completed.current) return
    completed.current = true
    onDone("No IDEs with Claude Code extension detected.")
  }, [availableIDEs.length, detectedIDEs, mode, onDone])

  if (!detectedIDEs) return <Text dimColor>Detecting IDEs…</Text>
  if (connectingIDE) return <Text dimColor>Connecting to {connectingIDE.name}…</Text>
  if (mode === "open") {
    if (availableIDEs.length === 0) return null
    return (
      <Dialog title="Select an IDE to open the project" onCancel={() => onDone("IDE selection cancelled")} color="ide">
        <SelectList
          items={availableIDEs.map((ide) => ({ label: ide.name, value: ide.port.toString() }))}
          onCancel={() => onDone("IDE selection cancelled")}
          onSelect={(value) => {
            const ide = availableIDEs.find((candidate) => candidate.port === Number.parseInt(value, 10))
            if (!ide) {
              onDone("No IDE selected.")
              return
            }
            void openProjectInIde(ide, directory).then((opened) => {
              onDone(
                opened
                  ? `Opened project in ${ide.name}`
                  : `Please open the project manually in ${ide.name}: ${directory}`,
              )
            })
          }}
          numbered={false}
        />
      </Dialog>
    )
  }

  const counts = availableIDEs.reduce<Record<string, number>>((result, ide) => {
    result[ide.name] = (result[ide.name] ?? 0) + 1
    return result
  }, {})
  const items = availableIDEs
    .map((ide) => ({
      label: ide.name,
      value: ide.port.toString(),
      description: counts[ide.name]! > 1 && ide.workspaceFolders.length > 0
        ? formatWorkspaceFolders(ide.workspaceFolders, directory)
        : undefined,
    }))
    .concat([{ label: "None", value: "None", description: undefined }])

  return (
    <Dialog
      title="Select IDE"
      subtitle="Connect to an IDE for integrated development features."
      onCancel={() => onDone("IDE selection cancelled")}
      color="ide"
    >
      <Box flexDirection="column">
        {availableIDEs.length === 0 ? (
          <Text dimColor>
            No available IDEs detected. Make sure your IDE has the Claude Code extension or plugin installed and is running.
          </Text>
        ) : (
          <SelectList
            items={items}
            defaultValue={currentIDE?.port.toString() ?? "None"}
            onCancel={() => onDone("IDE selection cancelled")}
            onSelect={(value) => {
              const selectedIDE = availableIDEs.find((ide) => ide.port === Number.parseInt(value, 10))
              if (!selectedIDE) {
                if (!currentIDE) {
                  onDone("No IDE selected.")
                  return
                }
                void actions.disconnectIde()
                  .then(() => onDone(`Disconnected from ${currentIDE.name}.`))
                  .catch((error) => onDone(`Failed to disconnect from ${currentIDE.name}: ${message(error)}`))
                return
              }
              if (!sessionID) {
                onDone("Error connecting to IDE: No active session.")
                return
              }
              setConnectingIDE(selectedIDE)
              const timeout = Promise.withResolvers<never>()
              const timer = setTimeout(
                () => timeout.reject(new Error(`Connection to ${selectedIDE.name} timed out.`)),
                IDE_CONNECTION_TIMEOUT_MS,
              )
              void Promise.race([actions.connectIde(selectedIDE), timeout.promise])
                .then(() => onDone(`Connected to ${selectedIDE.name}.`))
                .catch((error) => onDone(`Failed to connect to ${selectedIDE.name}: ${message(error)}`))
                .finally(() => clearTimeout(timer))
            }}
            numbered={false}
            descriptionLayout="below"
          />
        )}

        {availableIDEs.some((ide) => ide.name === "VS Code" || ide.name === "Visual Studio Code") ? (
          <Box marginTop={1}>
            <Text color="warning">Note: Only one Claude Code instance can be connected to VS Code at a time.</Text>
          </Box>
        ) : null}

        {unavailableIDEs.length > 0 ? (
          <Box marginTop={1} flexDirection="column">
            <Text dimColor>
              Found {unavailableIDEs.length} other running IDE(s). However, their workspace/project directories do not match the current cwd.
            </Text>
            <Box marginTop={1} flexDirection="column">
              {unavailableIDEs.map((ide, index) => (
                <Box key={`${ide.port}:${index}`} paddingLeft={3}>
                  <Text dimColor>• {ide.name}: {formatWorkspaceFolders(ide.workspaceFolders, directory)}</Text>
                </Box>
              ))}
            </Box>
          </Box>
        ) : null}
      </Box>
    </Dialog>
  )
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
