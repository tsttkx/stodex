import type { ConfigProvidersResponse, GlobalEvent, Session, SessionMessage, SessionV2Info, StodexClient } from "@stodex-ai/sdk/v2"
import type { TuiConfig } from "./config"
import type { ThemeSetting } from "@anthropic/ink"

export type PermissionMode = "default" | "acceptEdits" | "plan" | "auto" | "bypassPermissions" | "dontAsk"

export type PromptSubmission = {
  id: string
  request?: Parameters<StodexClient["v2"]["session"]["prompt"]>[0]
  handoff?: () => PromptHandoff
}

export type PendingPrompt = { text: string; delivery: "steer" | "queue"; targetSessionID?: string; submission: PromptSubmission }
export type PromptHandoff = { prompts: PendingPrompt[]; draft: string }

export type EventSource = {
  subscribe: (handler: (event: GlobalEvent) => void, onReconnect?: () => void) => Promise<() => void>
}

export type StartupCatalog = {
  sessionID: string
  directory: string
  take: () => Promise<{ data: ConfigProvidersResponse }> | undefined
}

export type TuiArgs = {
  model?: string
  agent?: string
  prompt?: string
  promptHandoff?: PromptHandoff
  continue?: boolean
  sessionID?: string
  fork?: boolean
  auto?: boolean
  /** Claude Code canonical startup permission mode. */
  permissionMode?: PermissionMode
  agentView?: boolean
  fromAgentView?: boolean
  agentViewReturn?: "shell" | { sessionID: string; directory: string }
}

export type TuiInput = {
  url: string
  version?: string
  configDirectory?: string
  args: TuiArgs
  config: TuiConfig.Resolved
  onSnapshot?: () => Promise<string[]>
  directory?: string
  fetch?: typeof fetch
  headers?: RequestInit["headers"]
  events?: EventSource
  runtime?: { sessionID: string; pending: Promise<void> }
  startupSession?: SessionV2Info
  startupCatalog?: StartupCatalog
  startupHistory?: SessionMessage[]
  startup?: {
    connect: () => Promise<{
      url: string
      headers?: RequestInit["headers"]
      directory: string
      sessionID: string
      host: NonNullable<TuiInput["host"]>
      runtime?: { sessionID: string; pending: Promise<void> }
      startupSession?: SessionV2Info
      startupCatalog?: StartupCatalog
    }>
    cancel: () => void
  }
  claimAutoModeNotice?: () => boolean
  saveTheme?: (setting: ThemeSetting) => void
  saveSyntaxHighlightingDisabled?: (disabled: boolean) => void
  pluginHost?: unknown
  host?: {
    connect: (sessionID: string, directory: string) => Promise<{ url: string; headers: Record<string, string> }>
    release: (sessionID: string) => Promise<void>
    close?: (sessionID: string) => Promise<void>
  }
  navigateSession?: (sessionID: string, directory: string, fromAgentView?: boolean, prompt?: string, signal?: AbortSignal, agentViewReturn?: TuiArgs["agentViewReturn"], session?: Session, handoff?: () => PromptHandoff) => Promise<void>
}
