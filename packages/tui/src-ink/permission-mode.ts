import type { PermissionRuleset } from "@opencode-ai/sdk/v2"

export type PermissionMode = "default" | "acceptEdits" | "plan" | "auto"

export const permissionModes: Record<
  PermissionMode,
  {
    title: string
    symbol: string
    color?: "autoAccept" | "planMode" | "warning"
  }
> = {
  default: { title: "manual mode", symbol: "" },
  acceptEdits: { title: "accept edits", symbol: "⏵⏵", color: "autoAccept" },
  plan: { title: "plan mode", symbol: "", color: "planMode" },
  auto: { title: "auto mode", symbol: "⏵⏵", color: "warning" },
}

export function nextPermissionMode(mode: PermissionMode): PermissionMode {
  if (mode === "default") return "acceptEdits"
  if (mode === "acceptEdits") return "plan"
  if (mode === "plan") return "auto"
  return "default"
}

export function permissionModeRules(mode: PermissionMode, hasPlanAgent = true): PermissionRuleset {
  if (mode === "default") {
    return [
      { permission: "edit", pattern: "*", action: "ask" },
      { permission: "bash", pattern: "*", action: "ask" },
      { permission: "external_directory", pattern: "*", action: "ask" },
      { permission: "workflow.start", pattern: "*", action: "ask" },
    ]
  }
  if (mode === "acceptEdits") {
    return [
      { permission: "edit", pattern: "*", action: "allow" },
      { permission: "bash", pattern: "*", action: "ask" },
      { permission: "external_directory", pattern: "*", action: "ask" },
      { permission: "workflow.start", pattern: "*", action: "ask" },
    ]
  }
  if (mode === "plan") {
    return [
      { permission: "bash", pattern: "*", action: "deny" },
      { permission: "external_directory", pattern: "*", action: "deny" },
      { permission: "coordinator_execution", pattern: "*", action: "deny" },
      { permission: "coordinator_graph", pattern: "*", action: "deny" },
      { permission: "coordinator_tick", pattern: "*", action: "deny" },
      { permission: "coordinator_control", pattern: "*", action: "deny" },
      { permission: "coordinator_operations", pattern: "*", action: "deny" },
      { permission: "workflow.start", pattern: "*", action: "deny" },
      ...(hasPlanAgent ? [] : [{ permission: "edit", pattern: "*", action: "deny" as const }]),
    ]
  }
  // Stodex has no CCB safety-classifier service. Keep shell and out-of-workspace
  // actions interactive while allowing routine in-workspace edits.
  return [
    { permission: "edit", pattern: "*", action: "allow" },
    { permission: "bash", pattern: "*", action: "ask" },
    { permission: "external_directory", pattern: "*", action: "ask" },
    { permission: "workflow.start", pattern: "*", action: "ask" },
  ]
}

export function withPermissionModeRules(
  base: PermissionRuleset,
  mode: PermissionMode,
  hasPlanAgent = true,
): PermissionRuleset {
  if (mode === "plan") return permissionModeRules(mode, hasPlanAgent)
  return [...stripPermissionModeRules(base), ...permissionModeRules(mode, hasPlanAgent)]
}

function stripPermissionModeRules(base: PermissionRuleset): PermissionRuleset {
  const blocks = [
    permissionModeRules("plan", false),
    permissionModeRules("plan"),
    permissionModeRules("default"),
    permissionModeRules("acceptEdits"),
    permissionModeRules("auto"),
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
