import type { GlobalEvent, Session } from "@opencode-ai/sdk/v2"
import type { TuiConfig } from "./config"
import type { ThemeSetting } from "@anthropic/ink"

export type PermissionMode = "default" | "acceptEdits" | "plan" | "auto" | "bypassPermissions" | "dontAsk"

export type EventSource = {
  subscribe: (handler: (event: GlobalEvent) => void, onReconnect?: () => void) => Promise<() => void>
}

export type TuiArgs = {
  model?: string
  agent?: string
  prompt?: string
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
  saveTheme?: (setting: ThemeSetting) => void
  saveSyntaxHighlightingDisabled?: (disabled: boolean) => void
  pluginHost?: unknown
  host?: {
    connect: (sessionID: string, directory: string) => Promise<{ url: string; headers: Record<string, string> }>
    release: (sessionID: string) => Promise<void>
    close?: (sessionID: string) => Promise<void>
  }
  navigateSession?: (sessionID: string, directory: string, fromAgentView?: boolean, prompt?: string, signal?: AbortSignal, agentViewReturn?: TuiArgs["agentViewReturn"], session?: Session) => Promise<void>
}
