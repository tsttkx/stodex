import type { PermissionRuleset, Session } from "@stodex-ai/sdk/v2/client"
import { PermissionModeRules } from "@stodex-ai/schema/permission-mode"

export const permissionModes = PermissionModeRules.interactiveModes
export const permissionModeLabels = PermissionModeRules.labels
export type PermissionMode = PermissionModeRules.Mode

export function isPermissionMode(value: unknown): value is PermissionMode {
  return PermissionModeRules.modes.some((mode) => mode === value)
}

export function permissionModeRules(mode: PermissionMode): PermissionRuleset {
  return PermissionModeRules.rules(mode).map((rule) => ({
    permission: rule.action,
    pattern: rule.resource,
    action: rule.effect,
    origin: rule.origin,
  }))
}

export function permissionModeUpdate(session: Pick<Session, "metadata" | "permission">, mode: PermissionMode) {
  return {
    metadata: { ...session.metadata, permissionMode: mode },
    permission: PermissionModeRules.withRules(
      (session.permission ?? []).map(rule => ({ action: rule.permission, resource: rule.pattern, effect: rule.action, ...(rule.origin ? { origin: rule.origin } : {}) })),
      mode,
    ).map(rule => ({ permission: rule.action, pattern: rule.resource, action: rule.effect, ...(rule.origin ? { origin: rule.origin } : {}) })),
  }
}
