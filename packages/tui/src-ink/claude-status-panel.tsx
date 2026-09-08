import type { ConfigOutputStyleInfo } from "@opencode-ai/sdk/v2"
import React, { useLayoutEffect, useMemo, useState } from "react"
import { Settings } from "../src-claude/components/Settings/Settings"
import type { LocalJSXCommandContext } from "../src-claude/types/command"
import type { MCPServerConnection } from "../src-claude/services/mcp/types"
import { useSetAppState } from "../src-claude/state/AppState"
import { SettingsBoundaryProvider } from "../src-claude/stodex/settings-boundary"
import { setCwdState, setOriginalCwd, switchSession } from "../src-claude/bootstrap/state"
import { asSessionId } from "../src-claude/types/ids"
import { clearSessionMetadata, restoreSessionMetadata } from "../src-claude/utils/sessionStorage"
import type { ModelChoice } from "./state"
import { createSettingsBoundary } from "./claude-config-panel"
import type { ConfigData } from "./claude-config-panel"

export type ClaudeMcpStatus = { status: string; error?: string }

export function ClaudeStatusPanel({
  config,
  models,
  outputStyles,
  sessionID,
  sessionTitle,
  directory,
  version,
  model,
  mcp,
  onUpdate,
  onDone,
}: {
  config: ConfigData
  models: readonly ModelChoice[]
  outputStyles: readonly ConfigOutputStyleInfo[]
  sessionID?: string
  sessionTitle?: string
  directory: string
  version?: string
  model?: string
  mcp: Record<string, ClaudeMcpStatus>
  onUpdate: (scope: "project" | "global", patch: Record<string, unknown>) => Promise<void>
  onDone: (result?: string) => void
}) {
  const [boundary] = useState(() => createSettingsBoundary(config, models, outputStyles, onUpdate))
  const context = useMemo(() => ({
    messages: [],
    options: {
      ideInstallationStatus: null,
      mcpClients: [],
    },
  }) as unknown as LocalJSXCommandContext, [])

  return (
    <SettingsBoundaryProvider value={boundary}>
      <StatusRuntimeSync
        sessionID={sessionID}
        sessionTitle={sessionTitle}
        directory={directory}
        version={version}
        model={model}
        mcp={mcp}
      >
        <Settings onClose={onDone} context={context} defaultTab="Status" />
      </StatusRuntimeSync>
    </SettingsBoundaryProvider>
  )
}

function StatusRuntimeSync({
  children,
  sessionID,
  sessionTitle,
  directory,
  version,
  model,
  mcp,
}: React.PropsWithChildren<{
  sessionID?: string
  sessionTitle?: string
  directory: string
  version?: string
  model?: string
  mcp: Record<string, ClaudeMcpStatus>
}>) {
  const setAppState = useSetAppState()
  const clients = useMemo(() => toMcpClients(mcp), [mcp])
  useState(() => {
    setOriginalCwd(directory)
    setCwdState(directory)
    if (sessionID) switchSession(asSessionId(sessionID))
    clearSessionMetadata()
    if (sessionTitle) restoreSessionMetadata({ customTitle: sessionTitle })
    if (version) {
      ;(globalThis as typeof globalThis & { MACRO: { VERSION: string } }).MACRO.VERSION = version
    }
  })
  useLayoutEffect(() => {
    setAppState((current) => ({
      ...current,
      mainLoopModel: model ?? null,
      mainLoopModelForSession: null,
      mcp: {
        ...current.mcp,
        clients,
      },
    }))
  }, [clients, model, setAppState])
  return children
}

function toMcpClients(statuses: Record<string, ClaudeMcpStatus>) {
  return Object.entries(statuses).map(([name, status]) => {
    const type = status.status === "needs_auth" || status.status === "needs-auth"
      ? "needs-auth"
      : status.status === "connecting" || status.status === "pending"
        ? "pending"
        : status.status === "connected" || status.status === "disabled"
          ? status.status
          : "failed"
    return {
      name,
      type,
      config: {
        type: "stdio",
        command: name,
        args: [],
        scope: "dynamic",
      },
      ...(status.error ? { error: status.error } : {}),
    } as unknown as MCPServerConnection
  })
}
