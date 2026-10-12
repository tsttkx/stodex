export * as PermissionModeRules from "./permission-mode"

import type { Permission } from "./permission"

export const interactiveModes = ["default", "acceptEdits", "plan", "auto"] as const
export const modes = [...interactiveModes, "bypassPermissions", "dontAsk"] as const
export type Mode = (typeof modes)[number]

export const labels: Record<Mode, string> = {
  default: "manual mode on",
  acceptEdits: "accept edits on",
  plan: "plan mode on",
  auto: "auto mode on",
  bypassPermissions: "Bypass Permissions",
  dontAsk: "Don't Ask",
}

// Shared by the CLI and Web; session metadata selects the server-side classifier.
export function rules(mode: Mode): Permission.Ruleset {
  if (mode === "plan") return planRules
  if (mode === "dontAsk" || mode === "bypassPermissions")
    return [{ action: "*", resource: "*", effect: mode === "dontAsk" ? "deny" : "allow", origin: "mode" }]
  if (mode === "default") return autoRules.map(rule => rule.action === "edit" ? { ...rule, effect: "ask" } : rule)
  return autoRules
}

// Preserve the CLI's replacement order and migration of old untagged mode blocks.
export function withRules(base: Permission.Ruleset, mode: Mode): Permission.Ruleset {
  return [...stripRules(base), ...rules(mode)]
}

function stripRules(base: Permission.Ruleset): Permission.Ruleset {
  if (base.some(rule => rule.origin === "mode")) return base.filter(rule => rule.origin !== "mode")
  const legacyPlan = rules("plan").filter(rule => rule.action !== "edit")
  const blocks = [
    rules("plan"),
    [...legacyPlan, { action: "edit", resource: "*", effect: "deny" as const }],
    legacyPlan,
    rules("default"),
    rules("acceptEdits"),
    rules("auto"),
    rules("bypassPermissions"),
    rules("dontAsk"),
  ]
  const result: Permission.Rule[] = []
  for (let index = 0; index < base.length;) {
    const block = blocks.find(candidate => candidate.every((rule, offset) => {
      const existing = base[index + offset]
      return existing?.action === rule.action && existing.resource === rule.resource && existing.effect === rule.effect
    }))
    if (block) {
      index += block.length
      continue
    }
    result.push(base[index]!)
    index++
  }
  return result
}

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
