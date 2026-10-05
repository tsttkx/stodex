import type { PermissionRuleset } from "@opencode-ai/sdk/v2"
import { PermissionModeRules } from "@opencode-ai/schema/permission-mode"
import { PAUSE_ICON } from "../src-claude/constants/figures.js"
import type { PermissionMode } from "./types"

export type { PermissionMode } from "./types"
export type InteractivePermissionMode = Exclude<PermissionMode, "bypassPermissions" | "dontAsk">

export const permissionModes: Record<
  InteractivePermissionMode,
  {
    title: string
    symbol: string
    color?: "autoAccept" | "planMode" | "warning" | "error"
  }
> = {
  default: { title: "Manual mode", symbol: PAUSE_ICON },
  acceptEdits: { title: "Accept edits", symbol: "⏵⏵", color: "autoAccept" },
  plan: { title: "Plan Mode", symbol: PAUSE_ICON, color: "planMode" },
  auto: { title: "Auto mode", symbol: "⏵⏵", color: "warning" },
}

export const permissionModeDisplay: Record<
  PermissionMode,
  {
    title: string
    symbol: string
    color?: "autoAccept" | "planMode" | "warning" | "error"
  }
> = {
  ...permissionModes,
  bypassPermissions: { title: "Bypass Permissions", symbol: "⏵⏵", color: "error" },
  dontAsk: { title: "Don't Ask", symbol: "⏵⏵", color: "error" },
}

export function nextPermissionMode(mode: PermissionMode): PermissionMode {
  if (mode === "default") return "acceptEdits"
  if (mode === "acceptEdits") return "plan"
  if (mode === "plan") return "auto"
  return "default"
}

export function sessionPermissionMode(
  metadata: Readonly<Record<string, unknown>> | undefined,
  fallback: PermissionMode,
): PermissionMode {
  const mode = metadata?.permissionMode
  return typeof mode === "string" && Object.hasOwn(permissionModeDisplay, mode) ? (mode as PermissionMode) : fallback
}

export function permissionModeRules(mode: PermissionMode, _hasPlanAgent = true): PermissionRuleset {
  if (mode === "default") {
    return [
      { permission: "edit", pattern: "*", action: "ask", origin: "mode" },
      { permission: "bash", pattern: "*", action: "ask", origin: "mode" },
      { permission: "external_directory", pattern: "*", action: "ask", origin: "mode" },
      { permission: "workflow.start", pattern: "*", action: "ask", origin: "mode" },
    ]
  }
  if (mode === "acceptEdits") {
    return [
      { permission: "edit", pattern: "*", action: "allow", origin: "mode" },
      { permission: "bash", pattern: "*", action: "ask", origin: "mode" },
      { permission: "external_directory", pattern: "*", action: "ask", origin: "mode" },
      { permission: "workflow.start", pattern: "*", action: "ask", origin: "mode" },
    ]
  }
  if (mode === "plan") {
    return PermissionModeRules.planRules.map((rule) => ({ permission: rule.action, pattern: rule.resource, action: rule.effect, origin: rule.origin }))
  }
  if (mode === "dontAsk") return [{ permission: "*", pattern: "*", action: "deny", origin: "mode" }]
  if (mode === "bypassPermissions") return [{ permission: "*", pattern: "*", action: "allow", origin: "mode" }]
  // The backend applies CCB's classifier to these ask rules when the session
  // metadata identifies Auto Mode.
  return PermissionModeRules.autoRules.map((rule) => ({ permission: rule.action, pattern: rule.resource, action: rule.effect, origin: rule.origin }))
}

export function withPermissionModeRules(
  base: PermissionRuleset,
  mode: PermissionMode,
  hasPlanAgent = true,
): PermissionRuleset {
  return [...stripPermissionModeRules(base), ...permissionModeRules(mode, hasPlanAgent)]
}

function stripPermissionModeRules(base: PermissionRuleset): PermissionRuleset {
  if (base.some((rule) => rule.origin === "mode")) return base.filter((rule) => rule.origin !== "mode")
  // The previous generated plan block omitted edit when a plan agent existed,
  // or appended it last. Keep recognizing both untagged persisted shapes.
  const legacyPlan = permissionModeRules("plan").filter(rule => rule.permission !== "edit")
  const blocks = [
    permissionModeRules("plan"),
    [...legacyPlan, { permission: "edit", pattern: "*", action: "deny" as const }],
    legacyPlan,
    permissionModeRules("default"),
    permissionModeRules("acceptEdits"),
    permissionModeRules("auto"),
    permissionModeRules("bypassPermissions"),
    permissionModeRules("dontAsk"),
  ]
  const result: PermissionRuleset = []
  for (let index = 0; index < base.length; ) {
    const block = blocks.find((candidate) =>
      candidate.every((rule, offset) => {
        const existing = base[index + offset]
        return (
          existing?.permission === rule.permission &&
          existing.pattern === rule.pattern &&
          existing.action === rule.action
        )
      }),
    )
    if (block) {
      index += block.length
      continue
    }
    result.push(base[index]!)
    index++
  }
  return result
}
