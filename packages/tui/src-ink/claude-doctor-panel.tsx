import { Box, Pane, Text, useKeybindings, useTerminalSize } from "@anthropic/ink"
import type { KeybindingWarning } from "@anthropic/ink"
import figures from "figures"
import path from "node:path"
import { useEffect, useMemo, useState } from "react"
import { useAppActions } from "./state"
import {
  analyzeDoctorContext,
  detectUnreachablePermissionRules,
  type DoctorContextWarnings,
  type DoctorDiagnostic,
  type DoctorPermissionSource,
  type DoctorWarning,
} from "./claude-doctor"

type DoctorData = {
  diagnostic: DoctorDiagnostic
  context: DoctorContextWarnings
  unreachable: DoctorWarning | null
}

export function ClaudeDoctorPanel({
  configDirectory,
  directory,
  keybindingWarnings,
  onDone,
}: {
  configDirectory: string
  directory: string
  keybindingWarnings: KeybindingWarning[]
  onDone: () => void
}) {
  const actions = useAppActions()
  const { columns } = useTerminalSize()
  const [data, setData] = useState<DoctorData>()
  const [error, setError] = useState<string>()
  useKeybindings(
    {
      "confirm:yes": onDone,
      "confirm:no": onDone,
    },
    { context: "Confirmation" },
  )
  useEffect(() => {
    let active = true
    void Promise.all([
      actions.getDoctorDiagnostic(),
      actions.getContextData({ terminalWidth: Math.max(0, columns - 5) }),
      actions.getDoctorPermissionSources(),
    ])
      .then(([diagnostic, context, permissionSources]) => {
        if (!active) return
        setData({
          diagnostic,
          context: analyzeDoctorContext(context),
          unreachable: detectUnreachablePermissionRules(permissionSources),
        })
      })
      .catch((cause) => {
        if (active) setError(cause instanceof Error ? cause.message : String(cause))
      })
    return () => {
      active = false
    }
  }, [actions, columns])

  if (!data) {
    return (
      <Pane>
        <Text dimColor>{error ? `Failed to run diagnostics: ${error}` : "Checking installation status…"}</Text>
        {error ? <PressEnterToContinue /> : null}
      </Pane>
    )
  }

  const diagnostic = data.diagnostic
  const searchLocation =
    diagnostic.ripgrepStatus.mode === "builtin"
      ? "vendor"
      : diagnostic.ripgrepStatus.systemPath || "system"
  return (
    <Pane>
      <Box flexDirection="column">
        <Text bold>Diagnostics</Text>
        <Text>└ Currently running: {diagnostic.installationType} ({diagnostic.version})</Text>
        {diagnostic.packageManager ? <Text>└ Package manager: {diagnostic.packageManager}</Text> : null}
        <Text>└ Path: {diagnostic.installationPath}</Text>
        <Text>└ Invoked: {diagnostic.invokedBinary}</Text>
        <Text>└ Config install method: {diagnostic.configInstallMethod}</Text>
        <Text>└ Search: {diagnostic.ripgrepStatus.working ? "OK" : "Not working"} ({searchLocation})</Text>
        {diagnostic.multipleInstallations.length > 1 ? (
          <>
            <Text> </Text>
            <Text color="warning">Warning: Multiple installations found</Text>
            {diagnostic.multipleInstallations.map((installation) => (
              <Text key={`${installation.type}:${installation.path}`}>└ {installation.type} at {installation.path}</Text>
            ))}
          </>
        ) : null}
        {diagnostic.warnings.length > 0 ? (
          <>
            <Text> </Text>
            {diagnostic.warnings.map((warning) => (
              <Box key={`${warning.issue}:${warning.fix}`} flexDirection="column">
                <Text color="warning">Warning: {warning.issue}</Text>
                <Text>Fix: {warning.fix}</Text>
              </Box>
            ))}
          </>
        ) : null}
      </Box>

      <KeybindingWarnings
        warnings={keybindingWarnings}
        configDirectory={configDirectory}
        directory={directory}
      />

      {diagnostic.environmentVariables.length > 0 ? (
        <Box flexDirection="column">
          <Text bold>Environment Variables</Text>
          {diagnostic.environmentVariables.map((validation) => (
            <Text key={validation.name}>
              └ {validation.name}: <Text color={validation.status === "capped" ? "warning" : "error"}>{validation.message}</Text>
            </Text>
          ))}
        </Box>
      ) : null}

      {diagnostic.pluginErrors.length > 0 ? (
        <Box flexDirection="column">
          <Text bold color="error">Plugin Errors</Text>
          <Text color="error">└ {diagnostic.pluginErrors.length} plugin error(s) detected:</Text>
          {diagnostic.pluginErrors.map((pluginError, index) => (
            <Text key={`${pluginError}:${index}`} dimColor>{"  "}└ {pluginError}</Text>
          ))}
        </Box>
      ) : null}

      {diagnostic.agentParseErrors.length > 0 ? (
        <Box flexDirection="column">
          <Text bold color="error">Agent Parse Errors</Text>
          <Text color="error">└ Failed to parse {diagnostic.agentParseErrors.length} agent file(s):</Text>
          {diagnostic.agentParseErrors.map((failure, index) => (
            <Text key={`${failure.path}:${index}`} dimColor>{"  "}└ {failure.path}: {failure.error}</Text>
          ))}
        </Box>
      ) : null}

      {data.unreachable ? (
        <Box flexDirection="column">
          <Text bold color="warning">Unreachable Permission Rules</Text>
          <Text>└ <Text color="warning">{figures.warning} {data.unreachable.message}</Text></Text>
          {data.unreachable.details.map((detail, index) => (
            <Text key={`${detail}:${index}`} dimColor>{"  "}└ {detail}</Text>
          ))}
        </Box>
      ) : null}

      {data.context.memory || data.context.agents || data.context.mcp ? (
        <Box flexDirection="column">
          <Text bold>Context Usage Warnings</Text>
          <ContextWarning label="Files" warning={data.context.memory} />
          <ContextWarning label="Top contributors" warning={data.context.agents} />
          <ContextWarning label="MCP servers" warning={data.context.mcp} />
        </Box>
      ) : null}

      <PressEnterToContinue />
    </Pane>
  )
}

function KeybindingWarnings({
  warnings,
  configDirectory,
  directory,
}: {
  warnings: KeybindingWarning[]
  configDirectory: string
  directory: string
}) {
  const errors = warnings.filter((warning) => warning.severity === "error")
  const warned = warnings.filter((warning) => warning.severity === "warning")
  const locations = useMemo(
    () => [path.join(configDirectory, "keybindings.json"), path.join(directory, ".stodex", "keybindings.json")],
    [configDirectory, directory],
  )
  if (warnings.length === 0) return null
  return (
    <Box flexDirection="column" marginTop={1} marginBottom={1}>
      <Text bold color={errors.length > 0 ? "error" : "warning"}>Keybinding Configuration Issues</Text>
      <Text dimColor>Location: {locations.join(", ")}</Text>
      <Box marginLeft={1} flexDirection="column" marginTop={1}>
        {[...errors, ...warned].map((warning, index) => (
          <Box key={`${warning.message}:${index}`} flexDirection="column">
            <Box>
              <Text dimColor>└ </Text>
              <Text color={warning.severity === "error" ? "error" : "warning"}>
                [{warning.severity === "error" ? "Error" : "Warning"}]
              </Text>
              <Text dimColor> {warning.message}</Text>
            </Box>
            {warning.suggestion ? <Box marginLeft={3}><Text dimColor>→ {warning.suggestion}</Text></Box> : null}
          </Box>
        ))}
      </Box>
    </Box>
  )
}

function ContextWarning({ label, warning }: { label: string; warning: DoctorWarning | null }) {
  if (!warning) return null
  return (
    <>
      <Text>└ <Text color="warning">{figures.warning} {warning.message}</Text></Text>
      <Text>{"  "}└ {label}:</Text>
      {warning.details.map((detail, index) => (
        <Text key={`${detail}:${index}`} dimColor>{"    "}└ {detail}</Text>
      ))}
    </>
  )
}

function PressEnterToContinue() {
  return <Text color="permission">Press <Text bold>Enter</Text> to continue…</Text>
}
