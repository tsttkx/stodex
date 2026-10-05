export * as PermissionModeRules from "./permission-mode"

import type { Permission } from "./permission"

export const planRules: Permission.Ruleset = [
  { action: "edit", resource: "*", effect: "deny", origin: "mode" },
  { action: "bash", resource: "*", effect: "deny", origin: "mode" },
  { action: "external_directory", resource: "*", effect: "deny", origin: "mode" },
  { action: "coordinator_execution", resource: "*", effect: "deny", origin: "mode" },
  { action: "coordinator_graph", resource: "*", effect: "deny", origin: "mode" },
  { action: "coordinator_tick", resource: "*", effect: "deny", origin: "mode" },
  { action: "coordinator_control", resource: "*", effect: "deny", origin: "mode" },
  { action: "coordinator_operations", resource: "*", effect: "deny", origin: "mode" },
  { action: "workflow.start", resource: "*", effect: "deny", origin: "mode" },
]

export const autoRules: Permission.Ruleset = [
  { action: "edit", resource: "*", effect: "allow", origin: "mode" },
  { action: "bash", resource: "*", effect: "ask", origin: "mode" },
  { action: "external_directory", resource: "*", effect: "ask", origin: "mode" },
  { action: "workflow.start", resource: "*", effect: "ask", origin: "mode" },
]

export function restoreAutoOrigins(rules: Permission.Ruleset): Permission.Ruleset {
  if (rules.some((rule) => rule.origin === "mode")) return rules
  // Older auto sessions stored this complete generated block without origin.
  // A single wildcard ask is never sufficient evidence of a mode default.
  const start = rules.findLastIndex((_, index) => autoRules.every((rule, offset) => {
    const existing = rules[index + offset]
    return existing?.action === rule.action && existing.resource === rule.resource && existing.effect === rule.effect
  }))
  if (start < 0) return rules
  return rules.map((rule, index) => index >= start && index < start + autoRules.length ? { ...rule, origin: "mode" } : rule)
}
