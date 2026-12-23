import type { PermissionModeRules } from "./permission-mode"

const PERMISSION_SYSTEM_PROMPT = `Tools are executed in a user-selected permission mode. When you attempt to call a tool that is not automatically allowed by the user's permission mode or permission settings, the user will be prompted so that they can approve or deny the execution. If the user denies a tool you call, do not re-attempt the exact same tool call. Instead, think about why the user has denied the tool call and adjust your approach.`

const PLAN_MODE_SYSTEM_PROMPT = `## Plan Mode Active

Plan mode is active. The user indicated that they do not want you to execute yet -- you MUST NOT make any edits (with the exception of the plan file provided by Stodex), run any non-readonly tools (including changing configs or making commits), or otherwise make any changes to the system. This supercedes any other instructions you have received.

Explore the codebase, understand existing patterns, design the implementation approach, and present a concise final plan for user approval. Do not begin implementation until the user approves the plan.`

const AUTO_MODE_SYSTEM_PROMPT = `## Auto Mode Active

Tool permissions are reviewed automatically. Deleting data or modifying shared or production systems still requires explicit user confirmation.
Avoid data exfiltration. Post messages to chat platforms or work tickets only when the user directs you to. Share secrets only with explicit authorization for both the specific secret and its destination.`

export function permissionModeSystemPrompt(mode: PermissionModeRules.Mode) {
  if (mode === "bypassPermissions" || mode === "dontAsk") return undefined
  if (mode === "plan") return `${PERMISSION_SYSTEM_PROMPT}\n\n${PLAN_MODE_SYSTEM_PROMPT}`
  if (mode === "auto") return `${PERMISSION_SYSTEM_PROMPT}\n\n${AUTO_MODE_SYSTEM_PROMPT}`
  return PERMISSION_SYSTEM_PROMPT
}
