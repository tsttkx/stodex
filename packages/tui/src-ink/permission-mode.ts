import type { PermissionRuleset } from "@stodex-ai/sdk/v2"
import { PermissionModeRules } from "@stodex-ai/schema/permission-mode"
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
  return PermissionModeRules.rules(mode).map(rule => ({ permission: rule.action, pattern: rule.resource, action: rule.effect, origin: rule.origin }))
}

export function withPermissionModeRules(base: PermissionRuleset, mode: PermissionMode, _hasPlanAgent = true): PermissionRuleset {
  return PermissionModeRules.withRules(
    base.map(rule => ({ action: rule.permission, resource: rule.pattern, effect: rule.action, ...(rule.origin ? { origin: rule.origin } : {}) })),
    mode,
  ).map(rule => ({ permission: rule.action, pattern: rule.resource, action: rule.effect, ...(rule.origin ? { origin: rule.origin } : {}) }))
}
