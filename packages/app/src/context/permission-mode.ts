import type { PermissionRuleset, Session } from "@stodex-ai/sdk/v2/client"
import { PermissionModeRules } from "@stodex-ai/schema/permission-mode"

export const permissionModes = ["default", "acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions"] as const
export type PermissionMode = (typeof permissionModes)[number]

export function isPermissionMode(value: unknown): value is PermissionMode {
  return permissionModes.some((mode) => mode === value)
}

export function permissionModeRules(mode: PermissionMode): PermissionRuleset {
  if (mode === "dontAsk" || mode === "bypassPermissions") {
    return [{ permission: "*", pattern: "*", action: mode === "dontAsk" ? "deny" : "allow", origin: "mode" }]
  }
  return (mode === "plan" ? PermissionModeRules.planRules : PermissionModeRules.autoRules).map((rule) => ({
    permission: rule.action,
    pattern: rule.resource,
    action: mode === "default" && rule.action === "edit" ? "ask" : rule.effect,
    origin: "mode",
  }))
}

export function permissionModeUpdate(session: Pick<Session, "metadata" | "permission">, mode: PermissionMode) {
  const explicit = (session.permission ?? []).filter((rule) => rule.origin !== "mode")
  const generated = permissionModeRules(mode)
  return {
    metadata: { ...session.metadata, permissionMode: mode },
    permission: mode === "plan" ? [...explicit, ...generated] : [...generated, ...explicit],
  }
}
