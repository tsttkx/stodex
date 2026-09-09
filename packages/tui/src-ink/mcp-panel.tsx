import React, { useEffect, useRef, useState } from "react"
import { Dialog } from "../src-claude/components/design-system/Dialog"
import { Spinner } from "../src-claude/components/Spinner"
import { Box, Text } from "../src-claude/ink"
import type { ConfigData } from "./claude-config-panel"
import type { ClaudeMcpStatus } from "./claude-mcp-panel"
import { useAppActions } from "./state"

const ClaudeMcpPanel = React.lazy(() => import("./claude-mcp-panel").then((module) => ({ default: module.ClaudeMcpPanel })))
const MCPServerApprovalDialog = React.lazy(() => import("../src-claude/components/MCPServerApprovalDialog").then((module) => ({ default: module.MCPServerApprovalDialog })))

// Keep the native MCP dialog visible while Stodex loads its server-side state.
export function McpPanel({ args, startup, directory, onDone }: {
  args?: string
  startup?: boolean
  directory: string
  onDone: (message?: string) => void
}) {
  const actions = useAppActions()
  const [data, setData] = useState<{
    statuses: Record<string, ClaudeMcpStatus>
    config: ConfigData
    configDirectory: string
  }>()
  const [error, setError] = useState<string>()
  const [project, setProject] = useState<Awaited<ReturnType<typeof actions.getMcpProject>>>()
  const [saving, setSaving] = useState(false)
  const mounted = useRef(true)
  useEffect(() => () => { mounted.current = false }, [])
  useEffect(() => {
    if (startup && project && !project.pending.length && !project.errors.length && !saving && !error) onDone()
  }, [startup, project, saving, error, onDone])

  useEffect(() => {
    let active = true
    void actions.getMcpProject().then((project) => {
      if (active) setProject(project)
    }).catch((error) => {
      if (active) setError(error instanceof Error ? error.message : String(error))
    })
    void Promise.all([
      actions.getMcpStatus(),
      actions.getSettingsConfig(),
      actions.getMcpConfigDirectory(),
    ]).then(([statuses, config, configDirectory]) => {
      if (active) setData({ statuses, config, configDirectory })
    }).catch((error) => {
      if (active) setError(error instanceof Error ? error.message : String(error))
    })
    return () => { active = false }
  }, [actions.getMcpStatus, actions.getMcpProject, actions.getSettingsConfig, actions.getMcpConfigDirectory])

  const pending = <Dialog title="Manage MCP servers" onCancel={() => onDone()}
    inputGuide={() => <Text>Esc to cancel</Text>}>
    {error ? <Text color="error">Failed to load MCP servers: {error}</Text>
      : <Box><Spinner /><Text> Loading MCP servers…</Text></Box>}
  </Dialog>

  const approval = project?.pending[0]
  if (approval && !saving) return <React.Suspense fallback={pending}>
    <Box flexDirection="column">
      {error && <Text color="error">{error}</Text>}
      <MCPServerApprovalDialog serverName={approval.name} onDone={() => {}} onChoice={(choice: "yes" | "yes_all" | "no") => {
        if (saving) return
        setSaving(true)
        setError(undefined)
        void actions.approveMcpProject(approval.name, choice).then(async () => {
          const [project, statuses] = await Promise.all([actions.getMcpProject(), actions.getMcpStatus()])
          if (!mounted.current) return
          setProject(project)
          setData((current) => current ? { ...current, statuses } : current)
        }).catch((error) => {
          if (mounted.current) setError(error instanceof Error ? error.message : String(error))
        }).finally(() => {
          if (mounted.current) setSaving(false)
        })
      }} />
    </Box>
  </React.Suspense>
  if (project?.errors.length) return <Dialog title="Manage MCP servers" onCancel={() => onDone()}
    inputGuide={() => <Text>Esc to cancel</Text>}>
    {project.errors.map((error) => <Text key={`${error.path}:${error.message}`} color="error">{error.path}: {error.message}</Text>)}
  </Dialog>
  if (!data || saving || error) return pending
  return <React.Suspense fallback={pending}>
    <ClaudeMcpPanel
      args={args}
      statuses={data.statuses}
      config={data.config}
      directory={directory}
      configDirectory={data.configDirectory}
      onRefresh={actions.getMcpStatus}
      onConnect={actions.connectMcp}
      onEnable={actions.enableMcp}
      onDisconnect={actions.disconnectMcp}
      onAuthenticate={actions.authenticateMcp}
      onRemoveAuthentication={actions.removeMcpAuthentication}
      onDone={onDone}
    />
  </React.Suspense>
}
