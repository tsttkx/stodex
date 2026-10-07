import type { WebHooksEntry } from "@stodex-ai/sdk/v2"

export type WebHook = WebHooksEntry

// CCB hooks navigation skips the matcher page for events without matchers.
export const webHookEvents = {
  PreToolUse: true,
  PostToolUse: true,
  PostToolUseFailure: true,
  PermissionDenied: true,
  Notification: true,
  UserPromptSubmit: false,
  SessionStart: true,
  SessionEnd: true,
  Stop: false,
  StopFailure: true,
  SubagentStart: true,
  SubagentStop: true,
  PreCompact: true,
  PostCompact: true,
  PermissionRequest: true,
  Setup: true,
  TeammateIdle: false,
  TaskCreated: false,
  TaskCompleted: false,
  Elicitation: true,
  ElicitationResult: true,
  ConfigChange: true,
  WorktreeCreate: false,
  WorktreeRemove: false,
  InstructionsLoaded: true,
  CwdChanged: false,
  FileChanged: false,
} satisfies Record<WebHook["event"], boolean>

export function webHookContent(hook: WebHook) {
  return hook.config.type === "command"
    ? hook.config.command
    : hook.config.type === "http"
      ? hook.config.url
      : hook.config.prompt
}
