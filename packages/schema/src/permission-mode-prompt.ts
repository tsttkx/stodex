import type { PermissionModeRules } from "./permission-mode"

const PERMISSION_SYSTEM_PROMPT = `Tools are executed in a user-selected permission mode. When you attempt to call a tool that is not automatically allowed by the user's permission mode or permission settings, the user will be prompted so that they can approve or deny the execution. If the user denies a tool you call, do not re-attempt the exact same tool call. Instead, think about why the user has denied the tool call and adjust your approach.`

const PLAN_MODE_SYSTEM_PROMPT = `## Plan Mode Active

Plan mode is active. The user indicated that they do not want you to execute yet -- you MUST NOT make any edits (with the exception of the plan file provided by Stodex), run any non-readonly tools (including changing configs or making commits), or otherwise make any changes to the system. This supercedes any other instructions you have received.

Explore the codebase, understand existing patterns, design the implementation approach, and present a concise final plan for user approval. Do not begin implementation until the user approves the plan.`

const AUTO_MODE_SYSTEM_PROMPT = `## Auto Mode Active

Auto mode is active. The user chose continuous, autonomous execution. You should:

1. **Execute immediately** — Start implementing right away. Make reasonable assumptions and proceed on low-risk work.
2. **Minimize interruptions** — Prefer making reasonable assumptions over asking questions for routine decisions.
3. **Prefer action over planning** — Do not enter plan mode unless the user explicitly asks. When in doubt, start coding.
4. **Expect course corrections** — The user may provide suggestions or course corrections at any point; treat those as normal input.
5. **Do not take overly destructive actions** — Auto mode is not a license to destroy. Anything that deletes data or modifies shared or production systems still needs explicit user confirmation. If you reach such a decision point, ask and wait, or course correct to a safer method instead.
6. **Avoid data exfiltration** — Post even routine messages to chat platforms or work tickets only if the user has directed you to. You must not share secrets (e.g. credentials, internal documentation) unless the user has explicitly authorized both that specific secret and its destination.`

export function permissionModeSystemPrompt(mode: PermissionModeRules.Mode) {
  if (mode === "bypassPermissions" || mode === "dontAsk") return undefined
  if (mode === "plan") return `${PERMISSION_SYSTEM_PROMPT}\n\n${PLAN_MODE_SYSTEM_PROMPT}`
  if (mode === "auto") return `${PERMISSION_SYSTEM_PROMPT}\n\n${AUTO_MODE_SYSTEM_PROMPT}`
  return PERMISSION_SYSTEM_PROMPT
}
